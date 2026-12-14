const REDACTED = "[redacted]";
const MIN_SECRET = 8;

/** Token shapes that are credentials wherever they appear. */
const PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/gu,
  /gh[pousr]_[A-Za-z0-9]{16,}/gu,
  /github_pat_[A-Za-z0-9_]{16,}/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu,
];

/** Anything the redactor may be handed: primitives, arrays and objects (possibly cyclic, so not `Json`). */
type Plain = string | number | boolean | bigint | symbol | null | undefined | object;

export type Redactor = <T extends Plain>(value: T) => T;

/**
 * Build the function every event and result payload goes through before it is stored or sent. It replaces, in every
 * string (and object key) of a nested JSON-like value, each exact secret value (values shorter than 8 characters are
 * ignored: they would redact ordinary text) and the token patterns above, with `[redacted]`. A secret that would be
 * escaped inside JSON text (quotes, backslashes, newlines) is matched in its escaped form as well. Returns a copy;
 * the input is never modified.
 */
export function createRedactor(secrets: Iterable<string>): Redactor {
  const needles = new Set<string>();
  for (const s of secrets) {
    if (s.length < MIN_SECRET) continue;
    needles.add(s);
    const escaped = JSON.stringify(s).slice(1, -1);
    if (escaped !== s) needles.add(escaped);
  }
  // Longest first: a secret that contains another one is replaced whole.
  const ordered = [...needles].sort((a, b) => b.length - a.length);

  const scrub = (text: string): string => {
    let out = text;
    for (const needle of ordered) if (out.includes(needle)) out = out.split(needle).join(REDACTED);
    for (const pattern of PATTERNS) out = out.replace(pattern, REDACTED);
    return out;
  };

  const walk = (value: Plain, seen: WeakSet<object>): Plain => {
    if (typeof value === "string") return scrub(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map((v) => walk(v, seen));
      // fromEntries defines own properties: assigning `out["__proto__"]` would call the setter and drop the field
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), walk(v, seen)]));
    } finally {
      seen.delete(value); // only an ancestor counts as a cycle; a shared sibling is fine
    }
  };

  return <T extends Plain>(value: T): T => walk(value, new WeakSet()) as T;
}
