// Pure query parsing, fuzzy scoring, and grouped ordering for the Cmd/Ctrl+K Command Palette.
// Zero DOM or React dependencies so ranking and prefix modes are unit-tested directly.

export type PaletteScope = "all" | "sessions" | "commands" | "projects";

export type PaletteGroup = "context" | "sessions" | "commands" | "projects" | "navigation";

export type PaletteItem = {
  id: string;
  group: PaletteGroup;
  title: string;
  subtitle?: string;
  keywords?: readonly string[];
  /** Higher values rank earlier within the same group or score tier. */
  priority?: number;
  /** Hide when the input is completely empty in `all` mode; still shown when searching or scoped. */
  hiddenWhenEmpty?: boolean;
};

export type ParsedPaletteQuery = {
  scope: PaletteScope;
  text: string;
  terms: string[];
};

export const GROUP_ORDER: readonly PaletteGroup[] = [
  "context",
  "sessions",
  "commands",
  "projects",
  "navigation",
];

export const GROUP_LABELS: Record<PaletteGroup, string> = {
  context: "当前上下文",
  sessions: "会话",
  commands: "快捷操作",
  projects: "项目 / 工作区",
  navigation: "导航页面",
};

const SCOPE_GROUPS: Record<PaletteScope, readonly PaletteGroup[]> = {
  all: GROUP_ORDER,
  sessions: ["sessions"],
  commands: ["context", "commands", "navigation"],
  projects: ["projects"],
};

/** Parses leading scope prefixes (`>` commands, `@` sessions, `#` projects) and search terms. */
export function parsePaletteQuery(raw: string): ParsedPaletteQuery {
  const trimmed = raw.trimStart();
  let scope: PaletteScope = "all";
  let rest = trimmed;
  if (trimmed.startsWith(">")) {
    scope = "commands";
    rest = trimmed.slice(1);
  } else if (trimmed.startsWith("@")) {
    scope = "sessions";
    rest = trimmed.slice(1);
  } else if (trimmed.startsWith("#")) {
    scope = "projects";
    rest = trimmed.slice(1);
  }
  const text = rest.trim().toLocaleLowerCase();
  const terms = text ? text.split(/\s+/).filter(Boolean) : [];
  return { scope, text, terms };
}

/**
 * Scores an ordered subsequence match (e.g. `wt` -> `worktree`, `fc` -> `focus`).
 * Returns 0 if `needle` is not a subsequence of `haystack`.
 */
export function subsequenceScore(haystack: string, needle: string): number {
  if (!needle || needle.length > haystack.length) return 0;
  let hi = 0;
  let score = 0;
  let streak = 0;
  for (let ni = 0; ni < needle.length; ni++) {
    const ch = needle[ni];
    let found = -1;
    for (let i = hi; i < haystack.length; i++) {
      if (haystack[i] === ch) {
        found = i;
        break;
      }
    }
    if (found === -1) return 0;
    const isBoundary = found === 0 || /[\s/_.:+-]/.test(haystack[found - 1]);
    if (found === hi) {
      streak += 1;
      score += 6 + Math.min(streak * 2, 10);
    } else {
      streak = 0;
      score += isBoundary ? 9 : 2;
    }
    hi = found + 1;
  }
  return Math.min(48, Math.round(score / needle.length) * 3);
}

function scoreTermAgainstField(field: string, term: string, weight: number): number {
  if (!field) return 0;
  if (field === term) return Math.round(200 * weight);
  if (field.startsWith(term)) return Math.round(130 * weight);
  const idx = field.indexOf(term);
  if (idx !== -1) {
    const isBoundary = idx === 0 || /[\s/_.:+-]/.test(field[idx - 1]);
    return Math.round((isBoundary ? 105 : 85) * weight);
  }
  const sub = subsequenceScore(field, term);
  return sub > 0 ? Math.round(sub * weight) : 0;
}

/**
 * Scores an item against all space-separated search terms (AND semantics).
 * Returns 0 when any term fails to match.
 */
export function scorePaletteItem(item: PaletteItem, terms: readonly string[]): number {
  if (terms.length === 0) return 1;
  const title = item.title.toLocaleLowerCase();
  const subtitle = (item.subtitle ?? "").toLocaleLowerCase();
  const keywords = (item.keywords ?? []).map((k) => k.toLocaleLowerCase());

  let total = 0;
  for (const term of terms) {
    let best = scoreTermAgainstField(title, term, 1.0);
    if (subtitle) {
      best = Math.max(best, scoreTermAgainstField(subtitle, term, 0.72));
    }
    for (const kw of keywords) {
      best = Math.max(best, scoreTermAgainstField(kw, term, 0.68));
    }
    if (best === 0) return 0;
    total += best;
  }
  return total + Math.min(18, Math.max(-10, (item.priority ?? 0) * 0.25));
}

export type FilterResult<T extends PaletteItem> = {
  scope: PaletteScope;
  query: ParsedPaletteQuery;
  items: T[];
};

const DEFAULT_EMPTY_LIMITS: Partial<Record<PaletteGroup, number>> = {
  context: 4,
  sessions: 8,
  commands: 8,
  projects: 5,
  navigation: 6,
};

/**
 * Filters and ranks command palette items.
 * - Empty query: keeps items grouped in `GROUP_ORDER`, applying gentle per-group limits in `all` mode.
 * - Non-empty query: ranks across all matching items by relevance score.
 */
export function filterPaletteItems<T extends PaletteItem>(
  items: readonly T[],
  rawQuery: string,
  emptyLimits: Partial<Record<PaletteGroup, number>> = DEFAULT_EMPTY_LIMITS,
): FilterResult<T> {
  const query = parsePaletteQuery(rawQuery);
  const allowed = new Set<PaletteGroup>(SCOPE_GROUPS[query.scope]);
  const scoped = items.filter((item) => allowed.has(item.group));

  if (query.terms.length === 0) {
    const out: T[] = [];
    for (const group of GROUP_ORDER) {
      if (!allowed.has(group)) continue;
      const inGroup = scoped
        .filter((item) => item.group === group && (query.scope !== "all" || !item.hiddenWhenEmpty))
        .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      const limit = query.scope === "all" ? emptyLimits[group] : undefined;
      out.push(...(limit !== undefined ? inGroup.slice(0, limit) : inGroup));
    }
    return { scope: query.scope, query, items: out };
  }

  const scored: { item: T; score: number; index: number }[] = [];
  for (let i = 0; i < scoped.length; i++) {
    const item = scoped[i];
    const score = scorePaletteItem(item, query.terms);
    if (score > 0) scored.push({ item, score, index: i });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ga = GROUP_ORDER.indexOf(a.item.group);
    const gb = GROUP_ORDER.indexOf(b.item.group);
    if (ga !== gb) return ga - gb;
    const pa = a.item.priority ?? 0;
    const pb = b.item.priority ?? 0;
    if (pb !== pa) return pb - pa;
    return a.index - b.index;
  });

  return { scope: query.scope, query, items: scored.map((s) => s.item) };
}

/** Replaces or sets the leading scope prefix in a raw palette input string. */
export function applyPaletteScope(raw: string, nextScope: PaletteScope): string {
  const { text } = parsePaletteQuery(raw);
  const prefix =
    nextScope === "commands"
      ? "> "
      : nextScope === "sessions"
        ? "@ "
        : nextScope === "projects"
          ? "# "
          : "";
  return text ? `${prefix}${text}` : prefix;
}
