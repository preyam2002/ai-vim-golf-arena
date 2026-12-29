// Word, sentence, paragraph, bracket and text-object movement over plain lines.
// The algorithms follow Vim's own (textobject.c and search.c), edge cases included.

export type Pos = { line: number; col: number };

/** A command that fails with a beep: it stops macros and changes nothing. */
export class Beep extends Error {}

const isBlank = (ch: string) => ch === " " || ch === "\t";
export const isKeywordChar = (ch: string) =>
  /[0-9A-Za-z_\u00c0-\u00ff]/.test(ch) || charClass(ch) >= 2;

function charClass(ch: string): number {
  if (ch === "" || isBlank(ch) || ch === "\u00a0") return 0;
  if (/[0-9A-Za-z_\u00c0-\u00ff]/.test(ch)) return 2;
  const code = ch.codePointAt(0)!;
  if (code < 0x100) return 1;
  if (/\p{Zs}/u.test(ch)) return 0;
  if (/\p{Extended_Pictographic}/u.test(ch)) return 3;
  if (/[\u3040-\u309f]/.test(ch)) return 4;
  if (/[\u30a0-\u30ff]/.test(ch)) return 5;
  if (/[\u4e00-\u9fff]/.test(ch)) return 6;
  return /[\p{L}\p{N}\p{M}]/u.test(ch) ? 2 : 1;
}

export const comparePos = (a: Pos, b: Pos) => a.line - b.line || a.col - b.col;

export const charLength = (line: string, col: number) =>
  (line.codePointAt(col) ?? 0) > 0xffff ? 2 : 1;

export const prevCol = (line: string, col: number) =>
  col >= 2 && line.codePointAt(col - 2)! > 0xffff ? col - 2 : col - 1;

/** A position that walks over characters, stopping on the end of each line. */
export class Walker {
  constructor(
    readonly lines: string[],
    public line: number,
    public col: number,
    private big = false
  ) {}

  get pos(): Pos {
    return { line: this.line, col: this.col };
  }
  set pos(p: Pos) {
    this.line = p.line;
    this.col = p.col;
  }
  char(): string {
    const text = this.lines[this.line];
    return text.slice(this.col, this.col + charLength(text, this.col));
  }
  cls(): number {
    const c = charClass(this.char());
    return this.big && c ? 1 : c;
  }
  private onEmptyLine() {
    return this.col === 0 && this.lines[this.line] === "";
  }
  /** 0: moved, 1: moved to the next line, 2: moved onto the line end, -1: at the end. */
  inc(): number {
    const text = this.lines[this.line];
    if (this.col < text.length) {
      this.col += charLength(text, this.col);
      return this.col < text.length ? 0 : 2;
    }
    if (this.line >= this.lines.length - 1) return -1;
    this.line++;
    this.col = 0;
    return 1;
  }
  dec(): number {
    if (this.col > 0) {
      this.col = prevCol(this.lines[this.line], this.col);
      return 0;
    }
    if (this.line === 0) return -1;
    this.line--;
    this.col = this.lines[this.line].length;
    return 1;
  }
  /** Like inc() and dec(), but without stopping on the end of a non-empty line. */
  incl(): number {
    let r = this.inc();
    if (r >= 1 && this.col) r = this.inc();
    return r;
  }
  decl(): number {
    let r = this.dec();
    if (r === 1 && this.col) r = this.dec();
    return r;
  }
  private skip(cls: number, forward: boolean): boolean {
    while (this.cls() === cls) {
      if ((forward ? this.inc() : this.dec()) === -1) return true;
    }
    return false;
  }

  wordForward(count: number, stopAtEol: boolean): boolean {
    while (--count >= 0) {
      const sclass = this.cls();
      const lastLine = this.line === this.lines.length - 1;
      let i = this.inc();
      if (i === -1 || (i >= 1 && lastLine)) return false;
      if (i >= 1 && stopAtEol && count === 0) return true;
      if (sclass !== 0) {
        while (this.cls() === sclass) {
          i = this.inc();
          if (i === -1 || (i >= 1 && stopAtEol && count === 0)) return true;
        }
      }
      while (this.cls() === 0) {
        if (this.onEmptyLine()) break;
        i = this.inc();
        if (i === -1 || (i >= 1 && lastLine)) return true;
      }
    }
    return true;
  }
  wordBack(count: number, stop = false): boolean {
    while (--count >= 0) {
      const sclass = this.cls();
      if (this.dec() === -1) return false;
      if (!stop || sclass === this.cls() || sclass === 0) {
        let onEmpty = false;
        while (this.cls() === 0) {
          if (this.onEmptyLine()) {
            onEmpty = true;
            break;
          }
          if (this.dec() === -1) return true;
        }
        if (onEmpty) {
          stop = false;
          continue;
        }
        if (this.skip(this.cls(), false)) return true;
      }
      this.inc();
      stop = false;
    }
    return true;
  }
  wordEnd(count: number, stop = false, stopAtEmpty = false): boolean {
    while (--count >= 0) {
      const sclass = this.cls();
      if (this.inc() === -1) return false;
      let onEmpty = false;
      if (this.cls() === sclass && sclass !== 0) {
        if (this.skip(sclass, true)) return false;
      } else if (!stop || sclass === 0) {
        while (this.cls() === 0) {
          if (stopAtEmpty && this.onEmptyLine()) {
            onEmpty = true;
            break;
          }
          if (this.inc() === -1) return false;
        }
        if (!onEmpty && this.skip(this.cls(), true)) return false;
      }
      if (!onEmpty) this.dec();
      stop = false;
    }
    return true;
  }
  wordEndBack(count: number, stopAtEol = false): boolean {
    while (--count >= 0) {
      const sclass = this.cls();
      let i = this.dec();
      if (i === -1) return false;
      if (stopAtEol && i === 1) return true;
      if (sclass !== 0) {
        while (this.cls() === sclass) {
          i = this.dec();
          if (i === -1 || (stopAtEol && i === 1)) return true;
        }
      }
      while (this.cls() === 0) {
        if (this.onEmptyLine()) break;
        i = this.dec();
        if (i === -1 || (stopAtEol && i === 1)) return true;
      }
    }
    return true;
  }
  backInLine() {
    const sclass = this.cls();
    while (this.col > 0) {
      this.dec();
      if (this.cls() !== sclass) {
        this.inc();
        break;
      }
    }
  }

  sentence(forward: boolean, count: number): boolean {
    const p = new Walker(this.lines, this.line, this.col);
    const step = () => (forward ? p.incl() : p.decl());
    let noskip = false;
    while (count--) {
      let found = false;
      if (p.char() === "") {
        do {
          if (step() === -1) break;
        } while (p.char() === "");
        if (forward) found = true;
      } else if (forward && p.col === 0 && this.lines[p.line] === "") {
        if (p.line === this.lines.length - 1) return false;
        p.line++;
        found = true;
      } else if (!forward) p.decl();

      if (!found) {
        let foundDot = false;
        for (;;) {
          const c = p.char();
          if (c === "" || !" \t.!?)]\"'".includes(c)) break;
          const t = new Walker(this.lines, p.line, p.col);
          if (t.decl() === -1 || (this.lines[t.line] === "" && forward)) break;
          if (foundDot) break;
          if (".!?".includes(c)) foundDot = true;
          if (")]\"'".includes(c) && !(t.char() && ".!?)]\"'".includes(t.char()))) break;
          p.decl();
        }
        const startLine = p.line;
        for (;;) {
          const c = p.char();
          if (c === "") {
            if (!forward && p.line !== startLine) {
              p.line++;
              p.col = 0;
            }
            break;
          }
          if (".!?".includes(c)) {
            const t = new Walker(this.lines, p.line, p.col);
            let r: number;
            do r = t.inc();
            while (r !== -1 && t.char() !== "" && ")]\"'".includes(t.char()));
            if (r === -1 || t.char() === "" || isBlank(t.char())) {
              p.pos = t.pos;
              if (p.char() === "") p.inc();
              break;
            }
          }
          if (step() === -1) {
            if (count) return false;
            noskip = true;
            break;
          }
        }
      }
      while (!noskip && isBlank(p.char())) if (p.incl() === -1) break;
    }
    this.pos = p.pos;
    return true;
  }

  firstBlank() {
    while (this.decl() !== -1) {
      if (!isBlank(this.char())) {
        this.incl();
        break;
      }
    }
  }
}

/** `}` and `{`; `inclusive` is set when it stops on the last character of the file. */
export function paragraph(
  lines: string[],
  from: number,
  forward: boolean,
  count: number
): (Pos & { inclusive: boolean }) | null {
  const dir = forward ? 1 : -1;
  let curr = from;
  while (count--) {
    let skipped = false;
    for (let first = true; ; first = false) {
      if (lines[curr] !== "") skipped = true;
      if (!first && skipped && lines[curr] === "") break;
      curr += dir;
      if (curr < 0 || curr >= lines.length) {
        if (count) return null;
        curr -= dir;
        break;
      }
    }
  }
  if (forward && curr === lines.length - 1 && lines[curr].length) {
    return { line: curr, col: prevCol(lines[curr], lines[curr].length), inclusive: true };
  }
  return { line: curr, col: 0, inclusive: false };
}

const escapedAt = (text: string, col: number) => {
  let n = 0;
  while (col - n > 0 && text[col - n - 1] === "\\") n++;
  return n % 2 === 1;
};

/**
 * Find the bracket matching `find`, walking from `from` (exclusive).
 * `open` is what increases the nesting depth.
 */
export function findMatch(
  lines: string[],
  from: Pos,
  open: string,
  find: string,
  forward: boolean,
  matchEscaped = false
): Pos | null {
  let { line, col } = from;
  let depth = 0;
  let evenQuotes = false;
  let inQuote = false;
  let startInQuotes = null as boolean | null;
  const enterLine = (at: number) => {
    const text = lines[line];
    let quotes = -1;
    let atStart = false;
    let i = 0;
    for (; i < text.length; i++) {
      if (i === at) atStart = (quotes & 1) === 1 ? false : true;
      if (text[i] === '"' && !(text[i - 1] === "'" && text[i + 1] === "'")) quotes++;
      if (text[i] === "\\" && i + 1 < text.length) i++;
    }
    evenQuotes = ((quotes + 1) & 1) === 0;
    if (!evenQuotes) inQuote = false;
    if (startInQuotes === null) {
      if (evenQuotes) {
        inQuote = atStart;
        if (inQuote) startInQuotes = true;
      }
    }
  };
  enterLine(col + (forward ? 0 : 1));
  for (;;) {
    if (forward) {
      if (col >= lines[line].length - 1) {
        if (line === lines.length - 1) return null;
        line++;
        col = 0;
        enterLine(-1);
        if (!lines[line]) continue;
      } else col++;
    } else if (col <= 0) {
      if (line === 0) return null;
      line--;
      col = lines[line].length - 1;
      enterLine(-1);
      if (col < 0) continue;
    } else col--;
    const text = lines[line];
    const c = text[col];
    if (c === '"' && open !== '"' && evenQuotes && !escapedAt(text, col)) {
      inQuote = !inQuote;
      startInQuotes = false;
      continue;
    }
    if (c === "'") {
      if (forward) {
        if (text[col + 1] === "\\" && text[col + 3] === "'") col += 3;
        else if (text[col + 1] && text[col + 2] === "'") col += 2;
      } else if (col > 1) {
        if (text[col - 2] === "'") col -= 2;
        else if (text[col - 2] === "\\" && col > 2 && text[col - 3] === "'") col -= 3;
      }
      continue;
    }
    if (inQuote && startInQuotes !== true) continue;
    if (c !== open && c !== find) continue;
    if (escapedAt(text, col) !== matchEscaped) continue;
    if (c === find) {
      if (depth === 0) return { line, col };
      depth--;
    } else depth++;
  }
}

/** The unmatched bracket around a position, as used by `[(`, `])` and text objects. */
export const findUnmatched = (lines: string[], from: Pos, ch: string): Pos | null => {
  const at = "([{<".indexOf(ch);
  if (at >= 0) return findMatch(lines, from, ")]}>"[at], ch, false);
  return findMatch(lines, from, "([{<"[")]}>".indexOf(ch)], ch, true);
};

/** The `%` motion without a count. */
export function matchPair(lines: string[], from: Pos): Pos | null {
  const text = lines[from.line];
  // After `$` in Visual mode the cursor is past the last character.
  let col = Math.min(from.col, Math.max(0, text.length - 1));
  while (col < text.length && !"()[]{}".includes(text[col])) col++;
  if (col >= text.length) return null;
  const c = text[col];
  const at = "([{".indexOf(c);
  const escaped = escapedAt(text, col);
  const start = { line: from.line, col };
  return at >= 0
    ? findMatch(lines, start, c, ")]}"[at], true, escaped)
    : findMatch(lines, start, c, "([{"[")]}".indexOf(c)], false, escaped);
}

export type TextObject = {
  start: Pos;
  end: Pos;
  inclusive: boolean;
  linewise?: boolean;
};

const inIndent = (w: Walker, extra: number) => {
  const text = w.lines[w.line];
  const indent = /^[ \t]*/.exec(text)![0].length;
  return indent >= w.col + extra;
};

function wordObject(
  lines: string[],
  cursor: Pos,
  include: boolean,
  big: boolean,
  count: number,
  visual: Pos | null
): TextObject | null {
  const w = new Walker(lines, cursor.line, cursor.col, big);
  let start = visual ?? cursor;
  let inclusive = true;
  let includeWhite = false;
  if (!visual || comparePos(visual, cursor) === 0) {
    w.backInLine();
    start = w.pos;
    if ((w.cls() === 0) === include) {
      if (!w.wordEnd(1, true, true)) return null;
    } else {
      w.wordForward(1, true);
      if (w.col === 0) w.decl();
      else w.dec();
      if (include) includeWhite = true;
    }
    count--;
  }
  while (count > 0) {
    inclusive = true;
    if (visual && comparePos(w.pos, start) < 0) {
      if (w.decl() === -1) return null;
      if (include !== (w.cls() !== 0)) {
        if (!w.wordBack(1, true)) return null;
      } else {
        if (!w.wordEndBack(1, true)) return null;
        w.incl();
      }
    } else {
      if (w.incl() === -1) return null;
      if (include !== (w.cls() === 0)) {
        if (!w.wordForward(1, true) && count > 1) return null;
        if (w.col === 0) inclusive = false;
        else w.dec();
      } else if (!w.wordEnd(1, true, true)) return null;
    }
    count--;
  }
  if (includeWhite && (w.cls() !== 0 || (w.col === 0 && !inclusive))) {
    const s = new Walker(lines, start.line, start.col, big);
    if (s.col > 0) {
      s.dec();
      s.backInLine();
      if (s.cls() === 0 && s.col > 0) start = s.pos;
    }
  }
  return { start, end: w.pos, inclusive };
}

function paragraphObject(
  lines: string[],
  cursor: Pos,
  include: boolean,
  count: number,
  visual: Pos | null
): TextObject | null {
  const white = (l: number) => !/[^ \t]/.test(lines[l] ?? "");
  const startsPar = (l: number) => lines[l] === "";
  const last = lines.length - 1;
  if (visual && visual.line !== cursor.line) {
    const back = cursor.line < visual.line;
    const dir = back ? -1 : 1;
    const limit = back ? 0 : last;
    let l = cursor.line;
    for (let i = 0; i < count; i++) {
      if (l === limit) return null;
      let previous: boolean | null = null;
      for (let t = 0; t < 2; t++) {
        l += dir;
        const isWhite = white(l);
        if (previous === isWhite) {
          l -= dir;
          break;
        }
        while (
          l !== limit &&
          isWhite === white(l + dir) &&
          (isWhite || !startsPar(l + (dir > 0 ? 1 : 0)))
        ) {
          l += dir;
        }
        if (!include || l === limit) break;
        previous = isWhite;
      }
    }
    return { start: visual, end: { line: l, col: 0 }, inclusive: true, linewise: true };
  }
  let start = cursor.line;
  const whiteInFront = white(start);
  while (start > 0) {
    if (whiteInFront ? !white(start - 1) : white(start - 1)) break;
    start--;
  }
  let end = start;
  while (end <= last && white(end)) end++;
  end--;
  let i = count;
  if (!include && whiteInFront) i--;
  while (i--) {
    if (end === last) return null;
    const doWhite = !include && white(end + 1);
    if (include || !doWhite) {
      end++;
      while (end < last && !white(end + 1)) end++;
    }
    if (i === 0 && whiteInFront && include) break;
    if (include || doWhite) while (end < last && white(end + 1)) end++;
  }
  if (!whiteInFront && !white(end) && include) {
    while (start > 0 && white(start - 1)) start--;
  }
  return {
    start: { line: start, col: 0 },
    end: { line: end, col: 0 },
    inclusive: true,
    linewise: true,
  };
}

const nextChar = (lines: string[], from: Pos, ch: string): Pos | null => {
  for (let line = from.line; line < lines.length; line++) {
    const col = lines[line].indexOf(ch, line === from.line ? from.col : 0);
    if (col >= 0) return { line, col };
  }
  return null;
};

function blockObject(
  lines: string[],
  cursor: Pos,
  open: string,
  close: string,
  include: boolean,
  count: number,
  visual: Pos | null
): TextObject | null {
  const w = new Walker(lines, cursor.line, cursor.col);
  let oldStart = cursor;
  let oldEnd = cursor;
  let from = cursor;
  if (!visual || comparePos(visual, cursor) === 0) {
    if (open === "{") while (inIndent(w, 1)) if (w.inc() !== 0) break;
    from = w.pos;
    if (w.char() === open) from = { line: w.line, col: w.col + 1 };
  } else if (comparePos(visual, cursor) < 0) {
    oldStart = visual;
    from = visual;
  } else oldEnd = visual;

  let start: Pos | null = null;
  while (count-- > 0) {
    // Outside of any block, the next one in the text is used.
    const found: Pos | null =
      findUnmatched(lines, from, open) ?? (start ? null : nextChar(lines, cursor, open));
    if (!found) return null;
    from = start = found;
  }
  if (!start) return null;
  let end = findMatch(lines, start, open, close, true);
  if (!end) return null;
  let sol = false;
  const s = new Walker(lines, start.line, start.col);
  w.pos = end;
  while (!include) {
    s.incl();
    sol = w.col === 0;
    w.decl();
    if (open === "{") {
      while (inIndent(w, 1)) {
        sol = true;
        if (w.decl() !== 0) break;
      }
    }
    if (visual && comparePos(s.pos, oldStart) >= 0 && comparePos(oldEnd, w.pos) >= 0) {
      const outer = findUnmatched(lines, start, open);
      end = outer && findMatch(lines, outer, open, close, true);
      if (!outer || !end) return null;
      start = outer;
      s.pos = outer;
      w.pos = end;
    } else break;
  }
  if (visual) {
    if (sol && w.char() !== "") w.inc();
    return { start: s.pos, end: w.pos, inclusive: true };
  }
  if (sol) {
    w.incl();
    return { start: s.pos, end: w.pos, inclusive: false };
  }
  if (comparePos(s.pos, w.pos) <= 0) return { start: s.pos, end: w.pos, inclusive: true };
  return { start: s.pos, end: s.pos, inclusive: false };
}

function quoteObject(
  lines: string[],
  cursor: Pos,
  quote: string,
  include: boolean,
  count: number,
  visual: Pos | null
): TextObject | null {
  const text = lines[cursor.line];
  const next = (from: number, escapes: boolean) => {
    for (let i = from; i < text.length; i++) {
      if (escapes && text[i] === "\\") i++;
      else if (text[i] === quote) return i;
    }
    return -1;
  };
  let start: number;
  let end: number;
  const selected = visual && comparePos(visual, cursor) !== 0;
  if (selected && visual.line !== cursor.line) return null;
  if (selected) {
    // Repeating the object on a selection moves on to the quotes themselves.
    const [a, b] = [Math.min(visual.col, cursor.col), Math.max(visual.col, cursor.col)];
    if (text[a - 1] === quote && text[b + 1] === quote) {
      return {
        start: { line: cursor.line, col: a - 1 },
        end: { line: cursor.line, col: b + 1 },
        inclusive: true,
      };
    }
    start = next(b + 1, false);
    if (start < 0) return null;
    end = next(start + 1, true);
    if (end < 0) return null;
    return {
      start: visual,
      end: { line: cursor.line, col: include ? end : end - 1 },
      inclusive: true,
    };
  }
  if (text[cursor.col] === quote) {
    let from = 0;
    for (;;) {
      start = next(from, false);
      if (start < 0 || start > cursor.col) return null;
      end = next(start + 1, true);
      if (end < 0) return null;
      if (start <= cursor.col && cursor.col <= end) break;
      from = end + 1;
    }
  } else {
    start = cursor.col;
    while (start > 0) {
      start--;
      if (text[start] === quote && !escapedAt(text, start)) break;
    }
    if (text[start] !== quote) start = next(start, false);
    if (start < 0) return null;
    end = next(start + 1, true);
    if (end < 0) return null;
  }
  if (include) {
    if (isBlank(text[end + 1] ?? "")) while (isBlank(text[end + 1] ?? "")) end++;
    else while (start > 0 && isBlank(text[start - 1])) start--;
  } else if (count < 2) {
    start++;
    if (visual && start === end) return null;
    return {
      start: { line: cursor.line, col: start },
      end: { line: cursor.line, col: visual ? end - 1 : end },
      inclusive: !!visual,
    };
  }
  return {
    start: { line: cursor.line, col: start },
    end: { line: cursor.line, col: end },
    inclusive: true,
  };
}

function tagObject(
  lines: string[],
  cursor: Pos,
  include: boolean,
  count: number,
  visual: Pos | null
): TextObject | null {
  const text = lines.join("\n");
  const starts: number[] = [];
  let total = 0;
  for (const line of lines) {
    starts.push(total);
    total += line.length + 1;
  }
  const offset = (p: Pos) => starts[p.line] + p.col;
  const toPos = (o: number): Pos => {
    let line = starts.length - 1;
    while (starts[line] > o) line--;
    return { line, col: o - starts[line] };
  };
  let at = offset(cursor);
  let from = visual ? Math.min(at, offset(visual)) : at;
  const to = visual ? Math.max(at, offset(visual)) : at;
  if (!visual || from === to) {
    const lineStart = starts[cursor.line];
    while (at < total && isBlank(text[at]) && !text.slice(lineStart, at).trim()) at++;
    from = at;
  }
  const open: { name: string; start: number; end: number }[] = [];
  const pairs: { start: number; innerStart: number; innerEnd: number; end: number }[] = [];
  for (const m of text.matchAll(/<(\/?)([^\s>/]+)(?:[^>]*[^>/])?>/g)) {
    if (!m[1]) {
      open.push({ name: m[2], start: m.index, end: m.index + m[0].length });
      continue;
    }
    for (let i = open.length - 1; i >= 0; i--) {
      if (open[i].name.toLowerCase() !== m[2].toLowerCase()) continue;
      pairs.push({
        start: open[i].start,
        innerStart: open[i].end,
        innerEnd: m.index,
        end: m.index + m[0].length,
      });
      open.length = i;
      break;
    }
  }
  const around = pairs
    .filter((p) => p.start <= from && p.end > Math.max(to, at))
    .sort((a, b) => b.start - a.start);
  for (const p of around) {
    const [a, b] = include ? [p.start, p.end] : [p.innerStart, p.innerEnd];
    // An inner selection that is already complete grows to the tags.
    if (visual && from !== to) {
      if (!include && a === from && b - 1 === to) {
        if (--count === 0) {
          return { start: toPos(p.start), end: toPos(p.end - 1), inclusive: true };
        }
        continue;
      }
      if (a >= from && b - 1 <= to) continue;
    }
    if (--count > 0) continue;
    if (a === b) return { start: toPos(a), end: toPos(a), inclusive: false };
    return { start: toPos(a), end: toPos(b - 1), inclusive: true };
  }
  return null;
}

function sentenceObject(
  lines: string[],
  cursor: Pos,
  include: boolean,
  count: number,
  visual: Pos | null
): TextObject | null {
  const w = new Walker(lines, cursor.line, cursor.col);
  const forward = (n: number, atStart: boolean) => {
    while (n--) {
      w.sentence(true, 1);
      if (atStart) w.firstBlank();
      if (n === 0 || atStart) w.decl();
      atStart = !atStart;
    }
  };
  if (visual && comparePos(visual, cursor) !== 0) {
    w.incl();
    const atStart = !isBlank(w.char());
    forward(include ? count * 2 : count, atStart);
    return { start: visual, end: w.pos, inclusive: true };
  }
  const p = new Walker(lines, cursor.line, cursor.col);
  const s = new Walker(lines, cursor.line, cursor.col);
  w.sentence(true, 1);
  while (isBlank(p.char())) if (p.incl() === -1) break;
  const startBlank = comparePos(p.pos, w.pos) === 0;
  if (startBlank) s.firstBlank();
  else {
    w.sentence(false, 1);
    s.pos = w.pos;
  }
  const n = include ? count * 2 : startBlank ? count - 1 : count;
  if (n > 0) forward(n, true);
  else w.decl();
  if (include) {
    if (startBlank) {
      w.firstBlank();
      if (isBlank(w.char())) w.decl();
    } else if (!isBlank(w.char())) s.firstBlank();
  }
  if (visual) return { start: s.pos, end: w.pos, inclusive: true };
  const inclusive = w.incl() === -1;
  return { start: s.pos, end: w.pos, inclusive };
}

/** `iw`, `a(`, `it` and so on. Returns null when there is no such object here. */
export function textObject(
  lines: string[],
  cursor: Pos,
  kind: string,
  include: boolean,
  count: number,
  visual: Pos | null
): TextObject | null {
  switch (kind) {
    case "w":
    case "W":
      return wordObject(lines, cursor, include, kind === "W", count, visual);
    case "p":
      return paragraphObject(lines, cursor, include, count, visual);
    case "s":
      return sentenceObject(lines, cursor, include, count, visual);
    case "t":
      return tagObject(lines, cursor, include, count, visual);
    case '"':
    case "'":
    case "`":
      return quoteObject(lines, cursor, kind, include, count, visual);
    case "(":
    case ")":
    case "b":
      return blockObject(lines, cursor, "(", ")", include, count, visual);
    case "{":
    case "}":
    case "B":
      return blockObject(lines, cursor, "{", "}", include, count, visual);
    case "[":
    case "]":
      return blockObject(lines, cursor, "[", "]", include, count, visual);
    case "<":
    case ">":
      return blockObject(lines, cursor, "<", ">", include, count, visual);
    default:
      return null;
  }
}
