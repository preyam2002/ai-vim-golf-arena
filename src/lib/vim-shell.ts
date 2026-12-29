// Browser versions of the few text filters that answers pipe the buffer through.

const expandSet = (set: string): string[] =>
  [
    ...set
      .replace(/\\([0-7]{1,3})/g, (_a, o: string) => String.fromCharCode(parseInt(o, 8)))
      .replace(/\\(.)/g, (_a, c: string) => ({ n: "\n", t: "\t", r: "\r" })[c] ?? c)
      .replace(/([\s\S])-([\s\S])/g, (all, a: string, b: string) => {
        const [lo, hi] = [a.charCodeAt(0), b.charCodeAt(0)];
        if (hi < lo) return all;
        return Array.from({ length: hi - lo + 1 }, (_, i) => String.fromCharCode(lo + i)).join("");
      }),
  ];

const unquote = (word: string) => word.replace(/^(['"])([\s\S]*)\1$/, "$2");

/** Run a pipeline of known filters. Returns null when a part is not supported. */
export function runShellFilter(command: string, input: string): string | null {
  let data = input;
  const parts = command.match(/(?:'[^']*'|"[^"]*"|[^|'"])+/g) ?? [];
  if (!parts.length) return null;
  for (const part of parts) {
    const words = (part.match(/(?:'[^']*'|"[^"]*"|\S)+/g) ?? []).map(unquote);
    const [name, ...args] = words;
    const lines = data.replace(/\n$/, "").split("\n");
    let out: string[];
    if (name === "tac" && !args.length) out = lines.reverse();
    else if (name === "rev" && !args.length) out = lines.map((l) => [...l].reverse().join(""));
    else if (name === "uniq" && !args.length) out = lines.filter((l, i) => i === 0 || l !== lines[i - 1]);
    else if (name === "wc" && args.join() === "-l") out = [String(lines.length)];
    else if ((name === "nl" && !args.length) || (name === "cat" && args.join() === "-n")) {
      out = lines.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`);
    } else if (name === "sort" && args.every((a) => /^-[nru]+$/.test(a))) {
      const flags = args.join("");
      const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      const value = (l: string) => parseFloat(l) || 0;
      out = lines.sort((a, b) => (flags.includes("n") ? value(a) - value(b) || byText(a, b) : byText(a, b)));
      if (flags.includes("r")) out.reverse();
      if (flags.includes("u")) out = out.filter((l, i) => i === 0 || l !== out[i - 1]);
    } else if (name === "tr" && args.length === 2) {
      if (args[0] === "-d") {
        const drop = new Set(expandSet(args[1]));
        data = [...data].filter((c) => !drop.has(c)).join("");
      } else {
        const from = expandSet(args[0]);
        const to = expandSet(args[1]);
        data = [...data]
          .map((c) => (from.includes(c) ? to[Math.min(from.lastIndexOf(c), to.length - 1)] : c))
          .join("");
      }
      continue;
    } else if (name === "sed" && args.length === 1) {
      const m = /^s(.)(.+?)\1(.*?)\1([gi]*)$/.exec(args[0]);
      if (!m) return null;
      const re = new RegExp(m[2], m[4]);
      out = lines.map((l) => l.replace(re, m[3].replace(/\$/g, "$$$$").replace(/\\(\d)/g, "$$$1")));
    } else return null;
    data = `${out.join("\n")}\n`;
  }
  return data;
}
