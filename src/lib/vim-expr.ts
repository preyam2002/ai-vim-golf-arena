// Vim script expression evaluator, covering what golf solutions use:
// arithmetic, strings, lists, dictionaries, lambdas and the common functions.
import { compileVimRegex, expandSubstitute, VimError } from "./vim-regex";
import { PI_DIGITS } from "./vim-pi";

export class VimFloat {
  constructor(readonly value: number) {}
}
export type VimFunc = { call: (args: VimValue[]) => VimValue; name: string };
export type VimDict = Map<string, VimValue>;
export type VimValue =
  | number
  | string
  | VimFloat
  | VimValue[]
  | VimDict
  | VimFunc;

/** What expressions can read and change outside themselves. */
export type VimExprHost = {
  lines: string[];
  cursor: { line: number; col: number };
  vars: Record<string, VimValue>;
  globals: Record<string, VimValue>;
  callFunction(name: string, args: VimValue[]): VimValue | undefined;
  ignorecase: boolean;
  submatch?: string[];
  getRegister: (name: string) => string;
  setRegister: (name: string, value: string, type?: string) => void;
  getOption: (name: string) => VimValue;
  mark: (name: string) => { line: number; col: number } | null;
  setLines: (at: number, remove: number, insert: string[]) => void;
  setCursor: (line: number, col: number) => void;
  search: (pattern: string, flags: string) => number;
  /** Report an error that ends the command line once the running command is done. */
  lateError: (error: VimError) => void;
};

const isDict = (v: VimValue): v is VimDict => v instanceof Map;
const isFunc = (v: VimValue): v is VimFunc =>
  typeof v === "object" && "call" in v && !Array.isArray(v);

const parseNumber = (text: string): number => {
  const m = /^([+-]?)(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO]?[0-7]+(?![0-9])|\d+)/.exec(text);
  if (!m) return 0;
  const body = m[2];
  let n: number;
  if (/^0[xX]/.test(body)) n = parseInt(body.slice(2), 16);
  else if (/^0[bB]/.test(body)) n = parseInt(body.slice(2), 2);
  else if (/^0[oO]/.test(body)) n = parseInt(body.slice(2), 8);
  else if (/^0[0-7]+$/.test(body)) n = parseInt(body, 8);
  else n = parseInt(body, 10);
  return m[1] === "-" ? -n : n;
};

export const toNumber = (v: VimValue): number => {
  if (typeof v === "number") return v;
  if (typeof v === "string") return parseNumber(v);
  if (v instanceof VimFloat) throw new VimError("E805: Using a Float as a Number");
  throw new VimError("E745: Using a List as a Number");
};

const formatFloat = (n: number): string => {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "nan" : n < 0 ? "-inf" : "inf";
  const abs = Math.abs(n);
  if (abs !== 0 && (abs < 0.001 || abs >= 1e7)) {
    return n
      .toExponential(6)
      .replace(/(\.\d*?)0+e/, "$1e")
      .replace(/\.e/, ".0e")
      .replace("e+", "e");
  }
  const text = n.toFixed(6).replace(/0+$/, "");
  return text.endsWith(".") ? `${text}0` : text;
};

export const toStr = (v: VimValue): string => {
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if (v instanceof VimFloat) return formatFloat(v.value);
  throw new VimError("E730: Using a List as a String");
};

const inspect = (v: VimValue): string => {
  if (typeof v === "string") return `'${v.replace(/'/g, "''")}'`;
  if (Array.isArray(v)) return `[${v.map(inspect).join(", ")}]`;
  if (isDict(v)) {
    return `{${[...v].map(([k, x]) => `${inspect(k)}: ${inspect(x)}`).join(", ")}}`;
  }
  if (isFunc(v)) return `function('${v.name}')`;
  return toStr(v);
};

const toFloat = (v: VimValue): number =>
  v instanceof VimFloat ? v.value : toNumber(v);
const truthy = (v: VimValue): boolean =>
  v instanceof VimFloat ? v.value !== 0 : toNumber(v) !== 0;
const bool = (b: boolean): number => (b ? 1 : 0);
const list = (v: VimValue): VimValue[] => {
  if (!Array.isArray(v)) throw new VimError("E714: List required");
  return v;
};
const func = (v: VimValue, run: (name: string, args: VimValue[]) => VimValue): VimFunc => {
  if (typeof v === "string") return { name: v, call: (a) => run(v, a) };
  if (isFunc(v)) return v;
  throw new VimError("E921: Invalid callback argument");
};

const equal = (a: VimValue, b: VimValue, ic: boolean): boolean => {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => equal(x, b[i], ic))
    );
  }
  if (isDict(a) || isDict(b)) {
    return (
      isDict(a) &&
      isDict(b) &&
      a.size === b.size &&
      [...a].every(([k, x]) => b.has(k) && equal(x, b.get(k)!, ic))
    );
  }
  if (isFunc(a) || isFunc(b)) return a === b;
  if (typeof a === "string" && typeof b === "string") {
    return ic ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
  return toFloat(a) === toFloat(b);
};

const compareStrings = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

const printf = (args: VimValue[]): string => {
  let next = 1;
  const arg = () => {
    if (next >= args.length) throw new VimError("E766: Insufficient arguments for printf()");
    return args[next++];
  };
  const out = toStr(args[0]).replace(
    /%([-+ 0#]*)(\*|\d+)?(?:\.(\*|\d+)?)?([a-zA-Z%])/g,
    (_all, flagText: string, widthText, precisionText, type: string, _o, whole: string) => {
      if (type === "%") return "%";
      let flags = flagText;
      let width = widthText === "*" ? toNumber(arg()) : Number(widthText ?? 0);
      if (width < 0) {
        flags += "-";
        width = -width;
      }
      const hasPrecision = /\./.test(_all);
      const precision = hasPrecision
        ? precisionText === "*"
          ? toNumber(arg())
          : Number(precisionText ?? 0)
        : undefined;
      void whole;
      const value = arg();
      let text: string;
      let numeric = true;
      if ("di".includes(type)) {
        const n = toNumber(value);
        text = String(Math.abs(n));
        if (precision !== undefined) text = text.padStart(precision, "0");
        const sign = n < 0 ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
        if (flags.includes("0") && !flags.includes("-") && precision === undefined) {
          text = text.padStart(width - sign.length, "0");
        }
        text = sign + text;
      } else if ("xXobBu".includes(type)) {
        const n = toNumber(value);
        const radix = "xX".includes(type) ? 16 : type === "o" ? 8 : type === "u" ? 10 : 2;
        text = (n < 0 ? BigInt.asUintN(64, BigInt(n)) : BigInt(n)).toString(radix);
        if (type === "X") text = text.toUpperCase();
        if (precision !== undefined) text = text.padStart(precision, "0");
        const prefix =
          flags.includes("#") && n !== 0 && "xXbB".includes(type) ? `0${type}` : "";
        if (flags.includes("0") && !flags.includes("-") && precision === undefined) {
          text = text.padStart(width - prefix.length, "0");
        }
        text = prefix + text;
      } else if ("fFeEgG".includes(type)) {
        const n = toFloat(value);
        if (!Number.isFinite(n)) text = Number.isNaN(n) ? "nan" : "inf";
        else if (type.toLowerCase() === "f") text = Math.abs(n).toFixed(precision ?? 6);
        else if (type.toLowerCase() === "e") {
          text = Math.abs(n)
            .toExponential(precision ?? 6)
            .replace(/e([+-])(\d)$/, "e$10$2");
        } else text = formatFloat(Math.abs(n));
        if (type < "a") text = text.toUpperCase();
        const sign = n < 0 ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
        if (flags.includes("0") && !flags.includes("-") && Number.isFinite(n)) {
          text = text.padStart(width - sign.length, "0");
        }
        text = sign + text;
      } else if (type === "c") {
        text = String.fromCodePoint(toNumber(value));
      } else {
        numeric = false;
        text = typeof value === "string" || typeof value === "number" || value instanceof VimFloat
          ? toStr(value)
          : inspect(value);
        if (precision !== undefined) text = [...text].slice(0, precision).join("");
      }
      const length = [...text].length;
      if (length >= width) return text;
      const padding = width - length;
      if (flags.includes("-")) return text + " ".repeat(padding);
      return (!numeric && flags.includes("0") ? "0" : " ").repeat(padding) + text;
    }
  );
  if (next < args.length) throw new VimError("E767: Too many arguments to printf()");
  return out;
};

const strftime = (format: string, time: number): string => {
  const d = new Date(time * 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const names = (opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", opts).format(d);
  const map: Record<string, () => string> = {
    Y: () => String(d.getFullYear()),
    y: () => pad(d.getFullYear() % 100),
    m: () => pad(d.getMonth() + 1),
    d: () => pad(d.getDate()),
    e: () => String(d.getDate()).padStart(2),
    H: () => pad(d.getHours()),
    I: () => pad(d.getHours() % 12 || 12),
    M: () => pad(d.getMinutes()),
    S: () => pad(d.getSeconds()),
    p: () => (d.getHours() < 12 ? "AM" : "PM"),
    a: () => names({ weekday: "short" }),
    A: () => names({ weekday: "long" }),
    b: () => names({ month: "short" }),
    B: () => names({ month: "long" }),
    j: () =>
      pad(
        Math.round(
          (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) -
            Date.UTC(d.getFullYear(), 0, 0)) /
            86400000
        ),
        3
      ),
    u: () => String(d.getDay() || 7),
    w: () => String(d.getDay()),
    F: () => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    T: () => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    s: () => String(time),
    "%": () => "%",
  };
  return format.replace(/%([a-zA-Z%])/g, (all, c: string) => map[c]?.() ?? all);
};

const strptime = (format: string, text: string): number => {
  const fields: string[] = [];
  const source = format.replace(/%([YmdHMS])|[\\^$.*+?()[\]{}|]/g, (all, f?: string) => {
    if (!f) return `\\${all}`;
    fields.push(f);
    return f === "Y" ? "(\\d{4})" : "(\\d{1,2})";
  });
  const m = new RegExp(`^${source}`).exec(text);
  if (!m) return 0;
  const get = (f: string, fallback: number) => {
    const i = fields.indexOf(f);
    return i < 0 ? fallback : Number(m[i + 1]);
  };
  const date = new Date(
    get("Y", 1970), get("m", 1) - 1, get("d", 1), get("H", 0), get("M", 0), get("S", 0)
  );
  return Math.floor(date.getTime() / 1000);
};

const displayWidth = (text: string, from = 0): number => {
  let col = from;
  for (const ch of text) {
    if (ch === "\t") col += 8 - (col % 8);
    else col += ch.codePointAt(0)! >= 0x1100 && /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\u{1f300}-\u{1faff}]/u.test(ch) ? 2 : 1;
  }
  return col - from;
};

type Lambda = { params: string[]; body: string };

export class VimExpression {
  private pos = 0;
  private skip = 0;

  constructor(
    private src: string,
    private host: VimExprHost,
    private scope: Record<string, VimValue> = {}
  ) {}

  /** Evaluate the expression at the start of the source; `rest` is what follows. */
  run(): { value: VimValue; rest: string } {
    const value = this.ternary();
    this.space();
    return { value, rest: this.src.slice(this.pos) };
  }

  private space() {
    while (/\s/.test(this.src[this.pos] ?? "")) this.pos++;
  }
  private rest() {
    return this.src.slice(this.pos);
  }
  private eat(re: RegExp): string | null {
    this.space();
    const m = re.exec(this.rest());
    if (!m) return null;
    this.pos += m[0].length;
    return m[0];
  }
  private expect(text: string) {
    this.space();
    if (!this.rest().startsWith(text)) {
      throw new VimError(`E15: Invalid expression: "${this.src}"`);
    }
    this.pos += text.length;
  }
  /** Parse without side effects when a branch is not taken. */
  private when(active: boolean, parse: () => VimValue): VimValue {
    if (active) return parse();
    this.skip++;
    try {
      return parse();
    } finally {
      this.skip--;
    }
  }

  private ternary(): VimValue {
    const cond = this.or();
    if (this.eat(/^\?\?/)) {
      const usable =
        !this.skip && (Array.isArray(cond) ? cond.length > 0 : cond !== "" && cond !== 0);
      const other = this.when(!usable, () => this.ternary());
      return usable ? cond : other;
    }
    if (!this.eat(/^\?/)) return cond;
    const yes = !this.skip && truthy(cond);
    const a = this.when(yes, () => this.ternary());
    this.expect(":");
    const b = this.when(!yes, () => this.ternary());
    return yes ? a : b;
  }
  private or(): VimValue {
    let left = this.and();
    while (this.eat(/^\|\|/)) {
      const known = !this.skip && truthy(left);
      const right = this.when(!known, () => this.and());
      left = this.skip ? 0 : bool(known || truthy(right));
    }
    return left;
  }
  private and(): VimValue {
    let left = this.comparison();
    while (this.eat(/^&&/)) {
      const known = !this.skip && !truthy(left);
      const right = this.when(!known, () => this.comparison());
      left = this.skip ? 0 : bool(!known && truthy(right));
    }
    return left;
  }
  private comparison(): VimValue {
    const left = this.additive();
    const op = this.eat(/^(==|!=|>=|<=|=~|!~|>|<|isnot\b|is\b)[#?]?/);
    if (!op) return left;
    const right = this.additive();
    if (this.skip) return 0;
    const ic = op.endsWith("?") || (!op.endsWith("#") && this.host.ignorecase);
    const name = op.replace(/[#?]$/, "");
    if (name === "=~" || name === "!~") {
      const found = this.exec(toStr(right), toStr(left), 0, ic) !== null;
      return bool(found === (name === "=~"));
    }
    if (name === "==" || name === "is") return bool(equal(left, right, ic));
    if (name === "!=" || name === "isnot") return bool(!equal(left, right, ic));
    let order: number;
    if (typeof left === "string" && typeof right === "string") {
      order = ic
        ? compareStrings(left.toLowerCase(), right.toLowerCase())
        : compareStrings(left, right);
    } else order = toFloat(left) - toFloat(right);
    if (name === ">") return bool(order > 0);
    if (name === "<") return bool(order < 0);
    if (name === ">=") return bool(order >= 0);
    return bool(order <= 0);
  }
  private additive(): VimValue {
    let left = this.multiplicative();
    for (;;) {
      const op = this.eat(/^(\.\.|\.(?!=)|\+(?!=)|-(?![=>]))/);
      if (!op) return left;
      const right = this.multiplicative();
      if (this.skip) continue;
      if (op[0] === ".") left = toStr(left) + toStr(right);
      else if (op === "+" && Array.isArray(left) && Array.isArray(right)) {
        left = [...left, ...right];
      } else if (left instanceof VimFloat || right instanceof VimFloat) {
        const [a, b] = [toFloat(left), toFloat(right)];
        left = new VimFloat(op === "+" ? a + b : a - b);
      } else {
        const [a, b] = [toNumber(left), toNumber(right)];
        left = op === "+" ? a + b : a - b;
      }
    }
  }
  private multiplicative(): VimValue {
    let left = this.unary();
    for (;;) {
      const op = this.eat(/^[*/%](?!=)/);
      if (!op) return left;
      const right = this.unary();
      if (this.skip) continue;
      if (left instanceof VimFloat || right instanceof VimFloat) {
        const [a, b] = [toFloat(left), toFloat(right)];
        if (op === "%") throw new VimError("E804: Cannot use '%' with Float");
        left = new VimFloat(op === "*" ? a * b : a / b);
      } else {
        const [a, b] = [toNumber(left), toNumber(right)];
        if (op === "*") left = a * b;
        else if (b === 0) left = op === "%" ? 0 : a > 0 ? Number.MAX_SAFE_INTEGER : a < 0 ? -Number.MAX_SAFE_INTEGER : 0;
        else left = op === "/" ? Math.trunc(a / b) : a % b;
      }
      if (left === 0) left = 0;
    }
  }
  private unary(): VimValue {
    const op = this.eat(/^[!+-]/);
    if (!op) return this.postfix(this.primary());
    const value = this.unary();
    if (this.skip) return 0;
    if (op === "!") return bool(!truthy(value));
    if (value instanceof VimFloat) return op === "-" ? new VimFloat(-value.value) : value;
    const n = toNumber(value);
    return op === "-" && n !== 0 ? -n : n;
  }

  private args(first: VimValue[] = []): VimValue[] {
    const args = first;
    while (!this.eat(/^\)/)) {
      args.push(this.ternary());
      if (!this.eat(/^,/)) {
        this.expect(")");
        break;
      }
    }
    return args;
  }

  private postfix(value: VimValue): VimValue {
    for (;;) {
      if (this.src[this.pos] === "[") {
        this.pos++;
        value = this.subscript(value);
        continue;
      }
      if (this.src[this.pos] === "(" && !this.skip && isFunc(value)) {
        this.pos++;
        value = value.call(this.args());
        continue;
      }
      const field = /^\.([a-zA-Z_]\w*)(?!\()/.exec(this.rest());
      if (field && !this.skip && isDict(value)) {
        this.pos += field[0].length;
        value = this.item(value, field[1]);
        continue;
      }
      const method = this.eat(/^->/);
      if (!method) return value;
      this.space();
      if (this.src[this.pos] === "{") {
        const lambda = this.primary();
        this.expect("(");
        const args = this.args([value]);
        value = this.skip || !isFunc(lambda) ? 0 : lambda.call(args);
      } else {
        const name = this.eat(/^[a-zA-Z_][\w:#]*/);
        if (!name) throw new VimError("E260: Missing name after ->");
        this.expect("(");
        const args = this.args([value]);
        value = this.skip ? 0 : this.call(name, args);
      }
    }
  }

  private item(dict: VimDict, key: string): VimValue {
    const value = dict.get(key);
    if (value === undefined) throw new VimError(`E716: Key not present in Dictionary: "${key}"`);
    return value;
  }

  private subscript(value: VimValue): VimValue {
    this.space();
    let from: VimValue = 0;
    let isSlice = false;
    let to: VimValue = -1;
    if (this.src[this.pos] !== ":") from = this.ternary();
    if (this.eat(/^:/)) {
      isSlice = true;
      this.space();
      if (this.src[this.pos] !== "]") to = this.ternary();
    }
    this.expect("]");
    if (this.skip) return 0;
    if (isDict(value)) return this.item(value, toStr(from));
    const source = Array.isArray(value) ? value : toStr(value);
    const length = source.length;
    let a = toNumber(from);
    if (!isSlice) {
      if (Array.isArray(source)) {
        if (a < 0) a += length;
        if (a < 0 || a >= length) throw new VimError("E684: List index out of range");
        return source[a];
      }
      return a < 0 ? "" : source[a] ?? "";
    }
    let b = toNumber(to);
    if (a < 0) a = Math.max(0, a + length);
    if (b < 0) b += length;
    return b < a ? (Array.isArray(source) ? [] : "") : source.slice(a, b + 1);
  }

  private primary(): VimValue {
    this.space();
    const c = this.src[this.pos];
    if (c === undefined) throw new VimError("E15: Invalid expression");
    if (c === "(") {
      this.pos++;
      const value = this.ternary();
      this.expect(")");
      return value;
    }
    if (c === "'") return this.singleQuoted();
    if (c === '"') return this.doubleQuoted();
    if (c === "[") {
      this.pos++;
      const items: VimValue[] = [];
      while (!this.eat(/^\]/)) {
        items.push(this.ternary());
        if (!this.eat(/^,/)) {
          this.expect("]");
          break;
        }
      }
      return items;
    }
    if (c === "{") return this.braces();
    if (c === "#" && this.src[this.pos + 1] === "{") {
      this.pos++;
      return this.dictionary(true);
    }
    if (c === "@") {
      const name = this.src[this.pos + 1] ?? '"';
      this.pos += 2;
      return this.skip ? "" : this.host.getRegister(name);
    }
    if (c === "&") {
      const name = this.eat(/^&(?:[lg]:)?[a-z]+/);
      return name && !this.skip ? this.host.getOption(name.replace(/^&([lg]:)?/, "")) : 0;
    }
    const float = this.eat(/^\d+\.\d+(?:[eE][+-]?\d+)?/);
    if (float) return new VimFloat(Number(float));
    const number = this.eat(/^(0[xX][0-9a-fA-F]+|0[bB][01]+|\d+)/);
    if (number) return parseNumber(number);
    const name = this.eat(/^(?:a:\d+|(?:[abglstvw]:)?[a-zA-Z_][\w#]*)/);
    if (!name) throw new VimError(`E15: Invalid expression: "${this.src}"`);
    if (this.src[this.pos] === "(") {
      this.pos++;
      const args = this.args();
      return this.skip ? 0 : this.call(name, args);
    }
    return this.skip ? 0 : this.variable(name);
  }

  private variable(name: string): VimValue {
    if (name in this.scope) return this.scope[name];
    if (name.startsWith("g:")) {
      const key = name.slice(2);
      if (key in this.host.globals) return this.host.globals[key];
    }
    const key = name.replace(/^l:/, "");
    if (key in this.host.vars) return this.host.vars[key];
    if (name === "v:warningmsg") return "";
    if (name === "v:lnum") return 0;
    if (name === "v:true") return 1;
    if (name === "v:false" || name === "v:null") return 0;
    if (name === "v:count") return 0;
    if (name === "v:count1") return 1;
    throw new VimError(`E121: Undefined variable: ${name}`);
  }

  private singleQuoted(): string {
    const m = /^'((?:[^']|'')*)'/.exec(this.rest());
    if (!m) throw new VimError("E115: Missing single quote");
    this.pos += m[0].length;
    return m[1].replace(/''/g, "'");
  }

  private doubleQuoted(): string {
    const m = /^"((?:[^"\\]|\\[\s\S])*)"/.exec(this.rest());
    if (!m) throw new VimError("E114: Missing double quote");
    this.pos += m[0].length;
    const simple: Record<string, string> = {
      n: "\n", r: "\r", t: "\t", e: "\x1b", b: "\b", f: "\f",
    };
    return m[1].replace(
      /\\(?:([0-7]{1,3})|[xX]([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|<([^>]+)>|([\s\S]))/g,
      (_all, oct, hex, u4, u8, key, ch) => {
        if (oct) return String.fromCharCode(parseInt(oct, 8));
        const code = hex ?? u4 ?? u8;
        if (code) return String.fromCodePoint(parseInt(code, 16));
        if (key) {
          const ctrl = /^[cC]-(.)$/.exec(key);
          if (ctrl) return String.fromCharCode(ctrl[1].toUpperCase().charCodeAt(0) & 31);
          const named: Record<string, string> = {
            esc: "\x1b", cr: "\r", tab: "\t", space: " ", lt: "<", bar: "|", nl: "\n",
          };
          return named[key.toLowerCase()] ?? "";
        }
        return simple[ch] ?? ch;
      }
    );
  }

  private braces(): VimValue {
    const m = /^\{\s*((?:[a-zA-Z_]\w*\s*,?\s*)*)->/.exec(this.rest());
    if (!m) return this.dictionary(false);
    this.pos += m[0].length;
    const start = this.pos;
    this.when(false, () => this.ternary());
    const lambda: Lambda = {
      params: m[1].split(",").map((p) => p.trim()).filter(Boolean),
      body: this.src.slice(start, this.pos),
    };
    this.expect("}");
    const { host, scope } = this;
    return {
      name: "<lambda>",
      call: (args) => {
        const inner = { ...scope };
        lambda.params.forEach((p, i) => {
          if (i < args.length) inner[p] = args[i];
        });
        return new VimExpression(lambda.body, host, inner).run().value;
      },
    };
  }

  private dictionary(literalKeys: boolean): VimDict {
    this.expect("{");
    const dict: VimDict = new Map();
    while (!this.eat(/^\}/)) {
      const key = literalKeys ? this.eat(/^[\w-]+/) ?? "" : this.ternary();
      this.expect(":");
      const value = this.ternary();
      if (!this.skip) dict.set(toStr(key), value);
      if (!this.eat(/^,/)) {
        this.expect("}");
        break;
      }
    }
    return dict;
  }

  private exec(pattern: string, text: string, from: number, ic = this.host.ignorecase) {
    const m = compileVimRegex(pattern, { ignorecase: ic }).exec(text, from);
    return m;
  }

  private match(args: VimValue[]) {
    const pattern = toStr(args[1]);
    const count = args[3] === undefined ? 1 : toNumber(args[3]);
    let from = args[2] === undefined ? 0 : Math.max(0, toNumber(args[2]));
    if (Array.isArray(args[0])) {
      for (let i = from; i < args[0].length; i++) {
        const item = args[0][i];
        const m = this.exec(pattern, typeof item === "string" ? item : inspect(item), 0);
        if (m) return { m, index: i };
      }
      return null;
    }
    const text = toStr(args[0]);
    // A start position hides everything before it, except for the third argument.
    for (let n = 1; ; n++) {
      if (from > text.length) return null;
      const m =
        args[3] === undefined && from > 0
          ? this.shift(this.exec(pattern, text.slice(from), 0), from)
          : this.exec(pattern, text, from);
      if (!m) return null;
      if (n >= count) return { m, index: m.start };
      from = m.start + 1;
    }
  }
  private shift(m: ReturnType<VimExpression["exec"]>, by: number) {
    return m && { ...m, start: m.start + by, end: m.end + by, rawStart: m.rawStart + by };
  }

  private lineNumber(v: VimValue): number {
    if (typeof v !== "string") return toNumber(v);
    if (v === ".") return this.host.cursor.line + 1;
    if (v === "$") return this.host.lines.length;
    if (v === "w0") return 1;
    if (v === "w$") return this.host.lines.length;
    if (v[0] === "'") return (this.host.mark(v[1])?.line ?? -1) + 1;
    return toNumber(v);
  }

  /** Run a map()/filter() callback with v:key and v:val set. */
  private callback(fn: VimValue): (key: VimValue, value: VimValue) => VimValue {
    if (typeof fn === "string") {
      return (key, value) =>
        new VimExpression(fn, this.host, {
          ...this.scope,
          "v:key": key,
          "v:val": value,
        }).run().value;
    }
    const f = func(fn, (n, a) => this.call(n, a));
    return (key, value) => f.call([key, value]);
  }

  private sort(items: VimValue[], how?: VimValue): VimValue[] {
    let compare: (a: VimValue, b: VimValue) => number;
    const text = (v: VimValue) => (typeof v === "string" ? v : inspect(v));
    if (how === undefined || how === 0 || how === "") {
      compare = (a, b) => {
        if (typeof a !== typeof b) return typeof a === "string" ? -1 : 1;
        return compareStrings(text(a), text(b));
      };
    } else if (how === 1 || how === "1" || how === "i") {
      compare = (a, b) => compareStrings(text(a).toLowerCase(), text(b).toLowerCase());
    } else if (how === "n") {
      const n = (v: VimValue) => (typeof v === "number" ? v : v instanceof VimFloat ? v.value : 0);
      compare = (a, b) => n(a) - n(b);
    } else if (how === "N") {
      compare = (a, b) => toFloat(a) - toFloat(b);
    } else {
      const f = func(how, (n, a) => this.call(n, a));
      compare = (a, b) => toNumber(f.call([a, b]));
    }
    return items.sort(compare);
  }

  call(name: string, args: VimValue[]): VimValue {
    const { host } = this;
    const str = (i: number) => toStr(args[i] ?? "");
    const num = (i: number, fallback = 0) =>
      args[i] === undefined ? fallback : toNumber(args[i]);
    const float = (fn: (n: number) => number) => new VimFloat(fn(toFloat(args[0])));
    const variable = this.scope[name] ?? host.vars[name.replace(/^g:/, "")];
    if (variable !== undefined && isFunc(variable)) return variable.call(args);
    const own = host.callFunction(name, args);
    if (own !== undefined) return own;

    switch (name) {
      case "submatch": {
        const value = host.submatch?.[num(0)] ?? "";
        return args[1] !== undefined && truthy(args[1]) ? value.split("\n") : value;
      }
      case "line":
        return this.lineNumber(args[0]);
      case "col":
      case "virtcol": {
        if (Array.isArray(args[0])) {
          const text = host.lines[this.lineNumber(args[0][0]) - 1];
          if (text === undefined) return 0;
          if (args[0][1] === "$") return text.length + 1;
          const c = toNumber(args[0][1]);
          return c > text.length + 1 ? 0 : c;
        }
        if (args[0] === "$") return (host.lines[host.cursor.line] ?? "").length + 1;
        const at = args[0] === "." ? host.cursor : host.mark(str(0).slice(1));
        if (!at) return 0;
        if (name === "col") return at.col + 1;
        return displayWidth((host.lines[at.line] ?? "").slice(0, at.col + 1));
      }
      case "getline": {
        const from = this.lineNumber(args[0]);
        if (args[1] === undefined) return host.lines[from - 1] ?? "";
        return host.lines.slice(Math.max(0, from - 1), this.lineNumber(args[1]));
      }
      case "setline": {
        const at = this.lineNumber(args[0]) - 1;
        const values = Array.isArray(args[1]) ? args[1].map(toStr) : [str(1)];
        if (at < 0 || at > host.lines.length) return 1;
        host.setLines(at, Math.min(values.length, host.lines.length - at), values);
        return 0;
      }
      case "append": {
        const at = this.lineNumber(args[0]);
        host.setLines(at, 0, Array.isArray(args[1]) ? args[1].map(toStr) : [str(1)]);
        return 0;
      }
      case "deletebufline": {
        const from = this.lineNumber(args[1]);
        const to = args[2] === undefined ? from : this.lineNumber(args[2]);
        host.setLines(from - 1, to - from + 1, []);
        return 0;
      }
      case "cursor": {
        const [l, c] = Array.isArray(args[0]) ? args[0] : args;
        host.setCursor(this.lineNumber(l) - 1, toNumber(c) - 1);
        return 0;
      }
      case "getpos":
      case "getcurpos": {
        const at = name === "getcurpos" || args[0] === "." ? host.cursor : host.mark(str(0).slice(1));
        return [0, (at?.line ?? -1) + 1, (at?.col ?? -1) + 1, 0];
      }
      case "search":
        return host.search(str(0), str(1));
      case "getreg":
        return host.getRegister(str(0) || '"');
      case "setreg":
        host.setRegister(
          str(0),
          Array.isArray(args[1]) ? `${args[1].map(toStr).join("\n")}\n` : str(1),
          args[2] === undefined ? undefined : str(2)
        );
        return 0;
      case "indent": {
        const text = host.lines[this.lineNumber(args[0]) - 1];
        return text === undefined ? -1 : displayWidth(/^\s*/.exec(text)![0]);
      }
      case "nextnonblank":
      case "prevnonblank": {
        const step = name === "nextnonblank" ? 1 : -1;
        let l = this.lineNumber(args[0]);
        while (host.lines[l - 1] !== undefined) {
          if (/\S/.test(host.lines[l - 1])) return l;
          l += step;
        }
        return 0;
      }
      case "len": {
        const v = args[0];
        if (Array.isArray(v)) return v.length;
        if (isDict(v)) return v.size;
        return new TextEncoder().encode(toStr(v)).length;
      }
      case "strlen":
        return new TextEncoder().encode(str(0)).length;
      case "strchars":
      case "strcharlen":
        return [...str(0)].length;
      case "strwidth":
      case "strdisplaywidth":
        return displayWidth(str(0), num(1));
      case "str2nr": {
        const base = num(1, 10);
        const text = str(0).trim();
        const prefix = base === 16 ? /^([+-]?)0[xX]/ : base === 2 ? /^([+-]?)0[bB]/ : /^([+-]?)0[oO]/;
        const n = parseInt(base === 10 ? text : text.replace(prefix, "$1"), base);
        return Number.isNaN(n) ? 0 : n;
      }
      case "str2float":
        return new VimFloat(parseFloat(str(0)) || 0);
      case "float2nr":
        return Math.trunc(toFloat(args[0])) || 0;
      case "printf":
        return printf(args);
      case "repeat": {
        const times = Math.max(0, num(1));
        if (Array.isArray(args[0])) {
          const items = args[0];
          return Array.from({ length: times }, () => items).flat() as VimValue[];
        }
        if (str(0).length * times > 2_000_000) throw new VimError("E342: Out of memory");
        return str(0).repeat(times);
      }
      case "reverse":
        return Array.isArray(args[0]) ? args[0].reverse() : [...str(0)].reverse().join("");
      case "join":
        return list(args[0])
          .map((v) => (typeof v === "string" ? v : Array.isArray(v) || isDict(v) ? inspect(v) : toStr(v)))
          .join(args[1] === undefined ? " " : str(1));
      case "split": {
        const text = str(0);
        const keepEmpty = args[2] !== undefined && truthy(args[2]);
        const pattern = args[1] === undefined || str(1) === "" ? "[\\x01- ]\\+" : str(1);
        const out: string[] = [];
        let at = 0;
        let from = 0;
        while (from <= text.length) {
          const m = this.exec(pattern, text, from);
          if (!m || m.start > text.length) break;
          if (m.end === m.start) {
            // An empty match splits between characters, never at the very start.
            const next = m.start === at ? m.start + 1 : m.start;
            if (next >= text.length) break;
            if (m.start === at) {
              const again = this.exec(pattern, text, next);
              if (!again || again.start >= text.length) break;
              if (again.end > again.start) {
                from = next;
                continue;
              }
              out.push(text.slice(at, again.start));
              at = again.start;
              from = at;
              continue;
            }
            out.push(text.slice(at, m.start));
            at = m.start;
            from = at;
            continue;
          }
          if (keepEmpty || m.start > at) out.push(text.slice(at, m.start));
          at = m.end;
          from = m.end;
        }
        if (keepEmpty || at < text.length) out.push(text.slice(at));
        return out;
      }
      case "map":
      case "mapnew":
      case "filter": {
        const run = this.callback(args[1]);
        const target = args[0];
        if (isDict(target)) {
          for (const [k, v] of [...target]) {
            const r = run(k, v);
            if (name !== "filter") target.set(k, r);
            else if (!truthy(r)) target.delete(k);
          }
          return target;
        }
        if (typeof target === "string") {
          const chars = [...target];
          return chars
            .map((c, i) => (name === "filter" ? (truthy(run(i, c)) ? c : "") : toStr(run(i, c))))
            .join("");
        }
        const items = list(target);
        if (name === "mapnew") return items.map((v, i) => run(i, v));
        const result =
          name === "map" ? items.map((v, i) => run(i, v)) : items.filter((v, i) => truthy(run(i, v)));
        items.splice(0, items.length, ...result);
        return items;
      }
      case "reduce": {
        const f = func(args[1], (n, a) => this.call(n, a));
        const items = [...(Array.isArray(args[0]) ? args[0] : [...str(0)])];
        let acc = args[2] ?? items.shift()!;
        for (const item of items) acc = f.call([acc, item]);
        return acc;
      }
      case "sort":
        return this.sort(list(args[0]), args[1]);
      case "uniq": {
        const items = list(args[0]);
        const ic = args[1] === "i" || args[1] === 1;
        const kept = items.filter((v, i) => i === 0 || !equal(v, items[i - 1], ic));
        items.splice(0, items.length, ...kept);
        return items;
      }
      case "range": {
        const from = args[1] === undefined ? 0 : num(0);
        const to = args[1] === undefined ? num(0) - 1 : num(1);
        const step = num(2, 1);
        if (step === 0) throw new VimError("E726: Stride is zero");
        const out: number[] = [];
        for (let n = from; step > 0 ? n <= to : n >= to; n += step) {
          if (out.length > 200_000) throw new VimError("E342: Out of memory");
          out.push(n);
        }
        return out;
      }
      case "abs":
        return args[0] instanceof VimFloat ? float(Math.abs) : Math.abs(num(0));
      case "max":
      case "min": {
        const values = (isDict(args[0]) ? [...args[0].values()] : list(args[0])).map(toNumber);
        return values.length ? values.reduce((a, b) => Math[name](a, b)) : 0;
      }
      case "pow":
        return new VimFloat(toFloat(args[0]) ** toFloat(args[1]));
      case "sqrt":
      case "floor":
      case "ceil":
      case "exp":
      case "log":
      case "log10":
      case "sin":
      case "cos":
      case "tan":
      case "atan":
      case "trunc":
        return float(Math[name]);
      case "round":
        return float((n) => Math.sign(n) * Math.round(Math.abs(n)));
      case "fmod":
        return new VimFloat(toFloat(args[0]) % toFloat(args[1]));
      case "and":
        return Number(BigInt(num(0)) & BigInt(num(1)));
      case "or":
        return Number(BigInt(num(0)) | BigInt(num(1)));
      case "xor":
        return Number(BigInt(num(0)) ^ BigInt(num(1)));
      case "invert":
        return -num(0) - 1;
      case "toupper":
        return str(0).toUpperCase();
      case "tolower":
        return str(0).toLowerCase();
      case "tr": {
        const from = [...str(1)];
        const to = [...str(2)];
        if (from.length !== to.length) throw new VimError("E475: Invalid argument");
        return [...str(0)].map((c) => (from.includes(c) ? to[from.indexOf(c)] : c)).join("");
      }
      case "trim": {
        const chars = args[1] === undefined ? null : new Set([...str(1)]);
        const drop = (c: string) => (chars ? chars.has(c) : c <= " " || c === "\u00a0");
        const text = [...str(0)];
        const dir = num(2);
        let a = 0;
        let b = text.length;
        if (dir !== 2) while (a < b && drop(text[a])) a++;
        if (dir !== 1) while (b > a && drop(text[b - 1])) b--;
        return text.slice(a, b).join("");
      }
      case "substitute":
        return this.substitute(str(0), str(1), args[2], str(3).includes("g"));
      case "match":
        return this.match(args)?.index ?? -1;
      case "matchend": {
        const found = this.match(args);
        return found ? found.m.end : -1;
      }
      case "matchstr": {
        const found = this.match(args);
        if (!found) return "";
        return Array.isArray(args[0]) ? args[0][found.index] : found.m.groups[0];
      }
      case "matchstrpos": {
        const found = this.match(args);
        return found ? [found.m.groups[0], found.m.start, found.m.end] : ["", -1, -1];
      }
      case "matchlist": {
        const found = this.match(args);
        if (!found) return [];
        return Array.from({ length: 10 }, (_, i) => found.m.groups[i] ?? "");
      }
      case "stridx":
        return str(0).indexOf(str(1), num(2));
      case "strridx":
        return str(0).lastIndexOf(str(1), args[2] === undefined ? undefined : num(2));
      case "strpart":
      case "strcharpart": {
        const text = name === "strpart" ? str(0).split("") : [...str(0)];
        const from = num(1);
        const to = args[2] === undefined ? text.length : from + num(2);
        return text.slice(Math.max(0, from), Math.max(0, to)).join("");
      }
      case "slice": {
        const end = args[2] === undefined ? undefined : num(2);
        return Array.isArray(args[0])
          ? args[0].slice(num(1), end)
          : [...str(0)].slice(num(1), end).join("");
      }
      case "strgetchar":
        return [...str(0)][num(1)]?.codePointAt(0) ?? -1;
      case "nr2char":
        return String.fromCodePoint(num(0));
      case "char2nr":
        return str(0).codePointAt(0) ?? 0;
      case "str2list":
        return [...str(0)].map((c) => c.codePointAt(0)!);
      case "list2str":
        return list(args[0]).map((n) => String.fromCodePoint(toNumber(n))).join("");
      case "escape":
        return [...str(0)].map((c) => (str(1).includes(c) ? `\\${c}` : c)).join("");
      case "string":
        return inspect(args[0]);
      case "eval":
        {
          const { value, rest } = new VimExpression(str(0), host, this.scope).run();
          // Vim complains about trailing blanks as well, but uses the value.
          if (rest || /\s$/.test(str(0))) host.lateError(new VimError(`E488: Trailing characters: ${rest}`));
          return value;
        }
      case "type": {
        const v = args[0];
        if (typeof v === "number") return 0;
        if (typeof v === "string") return 1;
        if (v instanceof VimFloat) return 5;
        return Array.isArray(v) ? 3 : isDict(v) ? 4 : 2;
      }
      case "get": {
        const fallback = args[2] ?? 0;
        if (isDict(args[0])) return args[0].get(str(1)) ?? fallback;
        const items = list(args[0]);
        const i = num(1);
        return items[i < 0 ? i + items.length : i] ?? fallback;
      }
      case "add":
        list(args[0]).push(args[1]);
        return args[0];
      case "insert":
        list(args[0]).splice(num(2), 0, args[1]);
        return args[0];
      case "extend":
        if (isDict(args[0]) && isDict(args[1])) {
          for (const [k, v] of args[1]) args[0].set(k, v);
        } else list(args[0]).push(...list(args[1]));
        return args[0];
      case "remove": {
        if (isDict(args[0])) {
          const value = this.item(args[0], str(1));
          args[0].delete(str(1));
          return value;
        }
        const items = list(args[0]);
        let i = num(1);
        if (i < 0) i += items.length;
        if (i < 0 || i >= items.length) throw new VimError("E684: List index out of range");
        if (args[2] === undefined) return items.splice(i, 1)[0];
        const end = num(2) < 0 ? num(2) + items.length : num(2);
        return items.splice(i, end - i + 1);
      }
      case "keys":
        return isDict(args[0]) ? [...args[0].keys()] : [];
      case "values":
        return isDict(args[0]) ? [...args[0].values()] : [];
      case "items":
        if (isDict(args[0])) return [...args[0]].map(([k, v]) => [k, v]);
        return (Array.isArray(args[0]) ? args[0] : [...str(0)]).map((v, i) => [i, v] as VimValue[]);
      case "has_key":
        return bool(isDict(args[0]) && args[0].has(str(1)));
      case "index": {
        const items = list(args[0]);
        const ic = args[3] !== undefined && truthy(args[3]);
        for (let i = num(2); i < items.length; i++) {
          if (typeof items[i] === typeof args[1] && equal(items[i], args[1], ic)) return i;
        }
        return -1;
      }
      case "count": {
        const ic = args[2] !== undefined && truthy(args[2]);
        if (typeof args[0] === "string") {
          const [text, part] = ic ? [str(0).toLowerCase(), str(1).toLowerCase()] : [str(0), str(1)];
          return part ? text.split(part).length - 1 : 0;
        }
        const values = isDict(args[0]) ? [...args[0].values()] : list(args[0]);
        return values.filter((v) => typeof v === typeof args[1] && equal(v, args[1], ic)).length;
      }
      case "flatten":
      case "flattennew": {
        const flat = list(args[0]).flat((args[1] === undefined ? 99 : num(1)) as 1) as VimValue[];
        if (name === "flatten") list(args[0]).splice(0, list(args[0]).length, ...flat);
        return name === "flatten" ? args[0] : flat;
      }
      case "copy":
      case "deepcopy": {
        const copy = (v: VimValue): VimValue => {
          const inner = name === "deepcopy" ? copy : (x: VimValue) => x;
          if (Array.isArray(v)) return v.map(inner);
          return isDict(v) ? new Map([...v].map(([k, x]) => [k, inner(x)])) : v;
        };
        return copy(args[0]);
      }
      case "empty": {
        const v = args[0];
        if (Array.isArray(v)) return bool(v.length === 0);
        if (isDict(v)) return bool(v.size === 0);
        return bool(v === "" || v === 0);
      }
      case "exists":
        return bool(str(0).replace(/^g:/, "") in host.vars || str(0) in this.scope);
      case "call":
        return func(args[0], (n, a) => this.call(n, a)).call([...list(args[1])]);
      case "function":
      case "funcref": {
        const fn = str(0);
        const bound = args[1] === undefined ? [] : list(args[1]);
        return { name: fn, call: (a) => this.call(fn, [...bound, ...a]) };
      }
      case "strftime":
        return strftime(str(0), args[1] === undefined ? Math.floor(Date.now() / 1000) : num(1));
      case "strptime":
        return strptime(str(0), str(1));
      case "localtime":
        return Math.floor(Date.now() / 1000);
      case "shiftwidth":
        return 8;
      case "mode":
        return "n";
      // The "Pi" challenge defines this function in its own start text.
      case "Pi":
        return PI_DIGITS;
      default:
        throw new VimError(`E117: Unknown function: ${name}`);
    }
  }

  private substitute(text: string, pattern: string, sub: VimValue, global: boolean): string {
    let out = "";
    let at = 0;
    let from = 0;
    while (from <= text.length) {
      const m = this.exec(pattern, text, from);
      if (!m) break;
      out += text.slice(at, m.start);
      if (typeof sub !== "string") {
        out += toStr(func(sub, (n, a) => this.call(n, a)).call([m.groups]));
      } else if (sub.startsWith("\\=")) {
        const host = { ...this.host, submatch: m.groups };
        out += toStr(new VimExpression(sub.slice(2), host, this.scope).run().value);
      } else out += expandSubstitute(sub, m.groups).replace(/\x00/g, "\n");
      at = m.end;
      if (m.end === m.start) {
        out += text.slice(at, at + 1);
        at++;
      }
      from = at;
      if (!global) break;
      if (from === text.length && m.end > m.start) break;
    }
    return out + text.slice(at);
  }
}
