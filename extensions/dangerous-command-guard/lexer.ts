/**
 * Minimal POSIX-shell lexer used by the dangerous-command guard.
 *
 * Goal: turn a bash command string into a list of *segments* (one per
 * pipeline/list element) with real argv tokens, so rules can match on the
 * command in argv0 position instead of grepping raw text. This is what stops
 * `docker run --rm`, `git commit -m "remove shutdown"` and `rg 'rm -rf'` from
 * being treated as dangerous.
 *
 * Quoting, comments, redirections, heredoc bodies and command substitutions are
 * all tracked. Substitution / heredoc payloads are handed back verbatim so the
 * analyzer can recurse into them - that is how `sh -c "sudo rm -rf /"` is still
 * caught even though the payload is quoted.
 *
 * Structure:
 *   - `read*` helpers consume one shell construct and report where it ended.
 *   - `HANDLERS` is an ordered dispatch table, one entry per construct.
 *   - `lex` only picks the matching handler and runs it.
 */

export interface Token {
  /** Unquoted value (quotes removed, backslash escapes resolved). */
  value: string;
  /** True if any part of the token was quoted. */
  quoted: boolean;
  /** Index in `value` where the first quoted part starts, or -1. */
  quoteStart: number;
  /** `[start, end)` ranges of `value` that came from '...' or "..." (empty quotes give empty ranges). */
  quotedRanges?: [number, number][];
  /** `[start, end)` ranges of `value` that came from a backslash escape outside quotes (`\{` gives `{`). */
  escapedRanges?: [number, number][];
  /** True if the token contained $(...) / `...` / $VAR expansion. */
  expanded: boolean;
}

export interface Redirect {
  /** ">", ">>", "<", ">&", ... */
  op: string;
  target: string;
}

export interface Segment {
  /** Operator that *precedes* this segment: null | "|" | "&&" | "||" | ";" | "&" | "(" | ")" */
  connector: string | null;
  /** Subshell nesting depth: `( ... )` raises it by one. */
  depth: number;
  tokens: Token[];
  redirects: Redirect[];
  /** Bodies of heredocs attached to this segment. */
  heredocs: string[];
  /** Inner text of every $(...) / `...` found in this segment. */
  substitutions: string[];
  /** `[start, end)` offsets of this segment in the lexed string (operators and heredoc bodies excluded). */
  start: number;
  end: number;
}

interface HeredocHeader {
  delim: string;
  strip: boolean;
}

const OPERATOR_CHARS = new Set([";", "|", "&", "\n"]);

function isBlank(c: string): boolean {
  return c === " " || c === "\t" || c === "\r";
}

// ---------------------------------------------------------------------------
// Construct readers
// ---------------------------------------------------------------------------

/** Index just past the closing quote of the quoted run starting at `i`. */
function skipQuoted(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== quote) {
    if (src[j] === "\\" && quote === '"') j++;
    j++;
  }
  return j;
}

/** Read a balanced `$( ... )`. `open` is the index of the paren. */
function readBalanced(src: string, open: number, oc: string, cc: string): [string, number] {
  let depth = 0;
  let i = open;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(src, i);
      continue;
    }
    if (c === oc) depth++;
    else if (c === cc) {
      depth--;
      if (depth === 0) return [src.slice(open + 1, i), i + 1];
    }
  }
  return [src.slice(open + 1), src.length];
}

/** Read a run delimited by a single character (`'...'`, `` `...` ``). */
function readDelimited(src: string, i: number, delim: string): [string, number] {
  const close = src.indexOf(delim, i + 1);
  const end = close === -1 ? src.length : close;
  return [src.slice(i + 1, end), end + 1];
}

/** `"..."` - expansions inside are captured as substitutions. */
function readDoubleQuoted(src: string, start: number, subs: string[]): [string, boolean, number] {
  let value = "";
  let expanded = false;
  let i = start + 1;
  while (i < src.length && src[i] !== '"') {
    if (src[i] === "\\") {
      value += src[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (src[i] === "$" && src[i + 1] === "(") {
      const [inner, next] = readBalanced(src, i + 1, "(", ")");
      subs.push(inner);
      expanded = true;
      i = next;
      continue;
    }
    if (src[i] === "`") {
      const [inner, next] = readDelimited(src, i, "`");
      subs.push(inner);
      expanded = true;
      i = next;
      continue;
    }
    if (src[i] === "$") expanded = true;
    value += src[i];
    i++;
  }
  return [value, expanded, i + 1];
}

/** `<<[-]DELIM` / `<<[-]'DELIM'` - returns the header, or null if malformed. */
function readHeredocHeader(src: string, start: number): [HeredocHeader | null, number] {
  let i = start + 2;
  let strip = false;
  if (src[i] === "-") {
    strip = true;
    i++;
  }
  while (i < src.length && isBlank(src[i])) i++;

  let delim = "";
  if (src[i] === "'" || src[i] === '"') {
    [delim, i] = readDelimited(src, i, src[i]);
  } else {
    while (i < src.length && !isBlank(src[i]) && !OPERATOR_CHARS.has(src[i])) delim += src[i++];
  }
  return [delim ? { delim, strip } : null, i];
}

/** Forward-only line cursor over the tail of the command string. */
function lineCursor(src: string, start: number) {
  let offset = start;
  return {
    /** Next line, or null at end of input. Consumes the trailing newline. */
    next(): string | null {
      if (offset >= src.length) return null;
      const nl = src.indexOf("\n", offset);
      const line = src.slice(offset, nl === -1 ? src.length : nl);
      offset = nl === -1 ? src.length : nl + 1;
      return line;
    },
    get index(): number {
      return offset;
    },
  };
}

/** Consume the bodies of every pending heredoc, starting at a line boundary. */
function readHeredocBodies(src: string, start: number, pending: HeredocHeader[]): [string[], number] {
  const cursor = lineCursor(src, start);
  const bodies = pending.map(({ delim, strip }) => {
    const body: string[] = [];
    for (;;) {
      const line = cursor.next();
      if (line === null) break;
      if ((strip ? line.trimStart() : line).trimEnd() === delim) break;
      body.push(line);
    }
    return body.join("\n");
  });
  return [bodies, cursor.index];
}

/** `>`, `>>`, `<`, `>&`, `<&` - returns the operator and the index of its target. */
function readRedirectOp(src: string, start: number): [string, number] {
  let op = src[start];
  let i = start + 1;
  if (src[i] === ">") {
    op += ">";
    i++;
  }
  if (src[i] === "&") {
    op += "&";
    i++;
  }
  while (i < src.length && isBlank(src[i])) i++;
  return [op, i];
}

// ---------------------------------------------------------------------------
// Lexer state
// ---------------------------------------------------------------------------

interface LexState {
  src: string;
  i: number;
  segments: Segment[];
  seg: Segment;
  /** Token under construction. */
  value: string;
  quoted: boolean;
  quoteStart: number;
  quotedRanges: [number, number][];
  escapedRanges: [number, number][];
  expanded: boolean;
  hasToken: boolean;
  /** Current subshell depth. */
  depth: number;
  pendingRedirect: string | null;
  pendingHeredocs: HeredocHeader[];
}

function newSegment(connector: string | null, depth: number, start = 0): Segment {
  return { connector, depth, tokens: [], redirects: [], heredocs: [], substitutions: [], start, end: start };
}

/** True once every character of the command has been consumed. */
function atEnd(s: LexState): boolean {
  return s.i >= s.src.length;
}

function append(s: LexState, text: string, opts?: { quoted?: boolean; escaped?: boolean; expanded?: boolean }): void {
  if (opts?.quoted && s.quoteStart === -1) s.quoteStart = s.value.length;
  if (opts?.quoted) s.quotedRanges.push([s.value.length, s.value.length + text.length]);
  if (opts?.escaped) s.escapedRanges.push([s.value.length, s.value.length + text.length]);
  s.value += text;
  s.quoted = s.quoted || opts?.quoted === true;
  s.expanded = s.expanded || opts?.expanded === true;
  s.hasToken = true;
}

function endToken(s: LexState): void {
  if (!s.hasToken) return;
  if (s.pendingRedirect) {
    s.seg.redirects.push({ op: s.pendingRedirect, target: s.value });
    s.pendingRedirect = null;
  } else {
    s.seg.tokens.push({ value: s.value, quoted: s.quoted, quoteStart: s.quoteStart, quotedRanges: s.quotedRanges, escapedRanges: s.escapedRanges, expanded: s.expanded });
  }
  s.value = "";
  s.quoted = false;
  s.quoteStart = -1;
  s.quotedRanges = [];
  s.escapedRanges = [];
  s.expanded = false;
  s.hasToken = false;
}

/** Close the current segment at source offset `end`; the next one starts at `nextStart`. */
function endSegment(s: LexState, nextConnector: string | null, end: number, nextStart: number): void {
  endToken(s);
  const { tokens, redirects, heredocs, substitutions } = s.seg;
  s.seg.end = end;
  if (tokens.length || redirects.length || heredocs.length || substitutions.length) s.segments.push(s.seg);
  s.seg = newSegment(nextConnector, s.depth, nextStart);
}

/** Source text of `segments[first..last]`, trimmed (e.g. a whole `a | b` pipeline). */
export function segmentSource(src: string, first: Segment, last: Segment = first): string {
  return src.slice(first.start, last.end).trim();
}

// ---------------------------------------------------------------------------
// Dispatch table - first matching handler consumes the character(s)
// ---------------------------------------------------------------------------

interface CharHandler {
  matches: (s: LexState, c: string) => boolean;
  handle: (s: LexState, c: string) => void;
}

const HANDLERS: CharHandler[] = [
  {
    // comment: only at the start of a word
    matches: (s, c) => c === "#" && !s.hasToken,
    handle: (s) => {
      const nl = s.src.indexOf("\n", s.i);
      s.i = nl === -1 ? s.src.length : nl;
    },
  },
  {
    matches: (_s, c) => c === "\\",
    handle: (s) => {
      if (s.src[s.i + 1] === "\n") {
        s.i += 2; // line continuation
        return;
      }
      append(s, s.src[s.i + 1] ?? "", { escaped: true });
      s.i += 2;
    },
  },
  {
    matches: (_s, c) => c === "'",
    handle: (s) => {
      const [inner, next] = readDelimited(s.src, s.i, "'");
      append(s, inner, { quoted: true });
      s.i = next;
    },
  },
  {
    matches: (_s, c) => c === '"',
    handle: (s) => {
      const [inner, expanded, next] = readDoubleQuoted(s.src, s.i, s.seg.substitutions);
      append(s, inner, { quoted: true, expanded });
      s.i = next;
    },
  },
  {
    matches: (s, c) => c === "$" && s.src[s.i + 1] === "(",
    handle: (s) => {
      const [inner, next] = readBalanced(s.src, s.i + 1, "(", ")");
      s.seg.substitutions.push(inner);
      append(s, `$(${inner})`, { expanded: true });
      s.i = next;
    },
  },
  {
    matches: (_s, c) => c === "`",
    handle: (s) => {
      const [inner, next] = readDelimited(s.src, s.i, "`");
      s.seg.substitutions.push(inner);
      append(s, "`sub`", { expanded: true });
      s.i = next;
    },
  },
  {
    matches: (_s, c) => c === "$",
    handle: (s, c) => {
      append(s, c, { expanded: true });
      s.i++;
    },
  },
  {
    // process substitution `<(...)` / `>(...)`: the payload runs, so recurse into it
    matches: (s, c) => (c === "<" || c === ">") && s.src[s.i + 1] === "(",
    handle: (s) => {
      const [inner, next] = readBalanced(s.src, s.i + 1, "(", ")");
      s.seg.substitutions.push(inner);
      append(s, "<(sub)", { expanded: true });
      s.i = next;
    },
  },
  {
    // heredoc header (`<<<` is a herestring, not a heredoc)
    matches: (s, c) => c === "<" && s.src[s.i + 1] === "<" && s.src[s.i + 2] !== "<",
    handle: (s) => {
      const [header, next] = readHeredocHeader(s.src, s.i);
      if (header) s.pendingHeredocs.push(header);
      s.i = next;
    },
  },
  {
    matches: (_s, c) => c === ">" || c === "<",
    handle: (s) => {
      endToken(s);
      const [op, next] = readRedirectOp(s.src, s.i);
      s.pendingRedirect = op;
      s.i = next;
    },
  },
  {
    // bare fd prefix, e.g. the `2` in `2>&1`
    matches: (s, c) => /[0-9]/.test(c) && !s.hasToken && (s.src[s.i + 1] === ">" || s.src[s.i + 1] === "<"),
    handle: (s) => {
      s.i++;
    },
  },
  {
    // subshell start: `(` at a word boundary. Mid-word `(` (`f()`, `arr=(...)`) stays literal.
    matches: (s, c) => c === "(" && !s.hasToken,
    handle: (s) => {
      s.depth += 1;
      endSegment(s, "(", s.i, s.i + 1);
      s.i++;
    },
  },
  {
    // subshell end or `case` pattern terminator: what follows is in command position
    matches: (_s, c) => c === ")",
    handle: (s) => {
      s.depth = Math.max(0, s.depth - 1);
      endSegment(s, ")", s.i, s.i + 1);
      s.i++;
    },
  },
  {
    matches: (_s, c) => OPERATOR_CHARS.has(c),
    handle: (s, c) => {
      const doubled = (c === "|" && s.src[s.i + 1] === "|") || (c === "&" && s.src[s.i + 1] === "&");
      const op = doubled ? c + c : c;
      const opStart = s.i;
      s.i += doubled ? 2 : 1;

      if (c === "\n" && s.pendingHeredocs.length) {
        const [bodies, next] = readHeredocBodies(s.src, s.i, s.pendingHeredocs);
        s.seg.heredocs.push(...bodies);
        s.pendingHeredocs = [];
        s.i = next;
      }
      endSegment(s, op === "\n" ? null : op, opStart, s.i);
    },
  },
  {
    matches: (_s, c) => isBlank(c),
    handle: (s) => {
      endToken(s);
      s.i++;
    },
  },
];

export function lex(command: string): Segment[] {
  const s: LexState = {
    src: command,
    i: 0,
    segments: [],
    seg: newSegment(null, 0),
    value: "",
    quoted: false,
    quoteStart: -1,
    quotedRanges: [],
    escapedRanges: [],
    expanded: false,
    hasToken: false,
    depth: 0,
    pendingRedirect: null,
    pendingHeredocs: [],
  };

  while (!atEnd(s)) {
    const c = s.src[s.i];
    const handler = HANDLERS.find((h) => h.matches(s, c));
    if (handler) {
      handler.handle(s, c);
    } else {
      append(s, c); // ordinary word character
      s.i++;
    }
  }

  endSegment(s, null, s.src.length, s.src.length);
  return s.segments;
}
