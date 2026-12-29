// Key notation <-> raw keys. Internally a key is one character, or a
// three-character "\x80XX" code for keys without a character (like Vim does).

const NAMED_KEYS: Record<string, string> = {
  esc: "\x1b",
  cr: "\r",
  enter: "\r",
  return: "\r",
  nl: "\n",
  tab: "\t",
  space: " ",
  lt: "<",
  gt: ">",
  bar: "|",
  bslash: "\\",
  nul: "\x00",
  bs: "\x80kb",
  backspace: "\x80kb",
  del: "\x80kD",
  delete: "\x80kD",
  up: "\x80ku",
  down: "\x80kd",
  left: "\x80kl",
  right: "\x80kr",
  home: "\x80kh",
  end: "\x80@7",
  pageup: "\x80kP",
  pagedown: "\x80kN",
  insert: "\x80kI",
};

const SPECIAL = /^<(?:[cC]-([^<>\s]|[lL][tT])|([a-zA-Z]+))>/;
const SPECIAL_PREFIX = /^<(?:[cC]-?[^<>\s]?|[a-zA-Z]{0,9})$/;

const parseSpecial = (
  input: string
): { notation: string; key: string } | null => {
  const m = SPECIAL.exec(input);
  if (!m) return null;
  if (m[1]) {
    const ch = m[1].toLowerCase() === "lt" ? "<" : m[1].toUpperCase();
    if (!/[A-Z@[\]\\^_]/.test(ch)) return null;
    return { notation: m[0], key: String.fromCharCode(ch.charCodeAt(0) & 31) };
  }
  const key = NAMED_KEYS[m[2].toLowerCase()];
  return key === undefined ? null : { notation: m[0], key };
};

/** Length of the next keystroke in notation form, or 0 when more input is needed. */
export const nextKeyLength = (input: string, final: boolean): number => {
  if (!input) return 0;
  if (input[0] === "<") {
    const special = parseSpecial(input);
    if (special) return special.notation.length;
    if (!final && SPECIAL_PREFIX.test(input)) return 0;
    return 1;
  }
  return input.codePointAt(0)! > 0xffff ? 2 : 1;
};

/** Translate notation ("ciw<Esc>") to raw keys. */
export const parseKeys = (input: string): string[] => {
  const keys: string[] = [];
  let i = 0;
  while (i < input.length) {
    const rest = input.slice(i, i + 16);
    const special = rest[0] === "<" ? parseSpecial(rest) : null;
    if (special) {
      keys.push(special.key);
      i += special.notation.length;
      continue;
    }
    const len = nextKeyLength(rest, true);
    keys.push(input.slice(i, i + len));
    i += len;
  }
  return keys;
};

/** Split already-raw text (register contents, :normal arguments) into keys. */
export const splitRawKeys = (raw: string): string[] => {
  const keys: string[] = [];
  for (let i = 0; i < raw.length; ) {
    const len =
      raw[i] === "\x80" && i + 2 < raw.length
        ? 3
        : raw.codePointAt(i)! > 0xffff
        ? 2
        : 1;
    keys.push(raw.slice(i, i + len));
    i += len;
  }
  return keys;
};
