import { AppError } from '../../kernel/errors.ts';

/**
 * Reading an Impeccable design spec.
 *
 * A spec is three files in the format the agency's tooling already writes:
 * `PRODUCT.md` with its schema marker, `DESIGN.md` with a YAML frontmatter, and
 * `.impeccable/design.json` (schema v2). Nothing here interprets a design — it
 * extracts the colour tokens and checks that a site would be readable with
 * them. No dependency is added for that: a tolerant line-based frontmatter
 * reader and `JSON.parse` are enough, and unknown keys must not break a spec
 * that a newer Impeccable writes.
 */

/** Fourteen colour tokens per mode, in the order the panel knows them. */
export const DESIGN_TOKEN_KEYS = [
  'paper',
  'paperRaised',
  'surface',
  'ink',
  'inkSoft',
  'inkMuted',
  'line',
  'lineStrong',
  'cobalt',
  'cobaltDeep',
  'signal',
  'good',
  'warn',
  'bad',
] as const;

export type DesignTokenKey = (typeof DESIGN_TOKEN_KEYS)[number];

export type DesignTokens = Record<DesignTokenKey, string>;

export interface DesignModes {
  light: DesignTokens;
  dark: DesignTokens;
}

/**
 * The kebab-case names Impeccable uses, per token. `dark-` prefixed keys carry
 * the dark mode, which is why a spec has 28 of them and not 14.
 */
const SPEC_NAMES: Record<DesignTokenKey, string> = {
  paper: 'paper',
  paperRaised: 'paper-raised',
  surface: 'surface',
  ink: 'ink',
  inkSoft: 'ink-soft',
  inkMuted: 'ink-muted',
  line: 'line',
  lineStrong: 'line-strong',
  cobalt: 'cobalt',
  cobaltDeep: 'cobalt-deep',
  signal: 'signal',
  good: 'good',
  warn: 'warn',
  bad: 'bad',
};

/** Size limits: generous for a real spec, small enough for a database row. */
export const MAX_PRODUCT_MD = 16 * 1024;
export const MAX_DESIGN_MD = 64 * 1024;
export const MAX_DESIGN_JSON = 128 * 1024;
export const MAX_SPEC_TOTAL = 200 * 1024;
export const MAX_DESIGN_SPECS = 40;

export const PRODUCT_MARKER = '<!-- impeccable:product-schema 1 -->';

/**
 * Readability floor, identical to `web/src/lib/themes.ts`. The API keeps its
 * own copy because a plugin may not import the web bundle; a parity test
 * compares both lists so they cannot drift apart.
 *
 * `PAPER_MIN_LUMINANCE` is deliberately absent: that is a rule for the panel's
 * own paper surface, not for a customer's website.
 */
export interface DesignContrastRule {
  foreground: DesignTokenKey;
  background: DesignTokenKey;
  minimum: number;
}

export const DESIGN_CONTRAST_RULES: readonly DesignContrastRule[] = [
  { foreground: 'ink', background: 'paper', minimum: 12 },
  { foreground: 'ink', background: 'paperRaised', minimum: 12 },
  { foreground: 'ink', background: 'surface', minimum: 12 },
  { foreground: 'inkSoft', background: 'paper', minimum: 5.5 },
  { foreground: 'inkSoft', background: 'surface', minimum: 5.5 },
  { foreground: 'inkMuted', background: 'paper', minimum: 4.5 },
  { foreground: 'inkMuted', background: 'surface', minimum: 4.5 },
  { foreground: 'cobalt', background: 'paper', minimum: 4.5 },
  { foreground: 'cobalt', background: 'surface', minimum: 4.5 },
  { foreground: 'good', background: 'paper', minimum: 4.5 },
  { foreground: 'good', background: 'surface', minimum: 4.5 },
  { foreground: 'warn', background: 'paper', minimum: 4.5 },
  { foreground: 'warn', background: 'surface', minimum: 4.5 },
  { foreground: 'bad', background: 'paper', minimum: 4.5 },
  { foreground: 'bad', background: 'surface', minimum: 4.5 },
  { foreground: 'signal', background: 'paper', minimum: 2.5 },
  { foreground: 'signal', background: 'surface', minimum: 2.5 },
];

// --- Colour maths ---------------------------------------------------------

const HEX_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function isHexColour(value: unknown): value is string {
  return typeof value === 'string' && HEX_PATTERN.test(value.trim());
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseHex(value: string): Rgb | null {
  if (!isHexColour(value)) return null;
  const digits = value.trim().slice(1);
  const full =
    digits.length === 3
      ? digits
          .split('')
          .map((part) => part + part)
          .join('')
      : digits;
  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16),
  };
}

/** Normalises a valid hex colour to lowercase `#rrggbb`. */
export function normalizeHex(value: string): string {
  const rgb = parseHex(value);
  if (!rgb) throw new Error(`not a hex colour: ${value}`);
  const part = (channel: number): string =>
    Math.max(0, Math.min(255, Math.round(channel)))
      .toString(16)
      .padStart(2, '0');
  return `#${part(rgb.r)}${part(rgb.g)}${part(rgb.b)}`;
}

function linearChannel(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(colour: string): number {
  const rgb = parseHex(colour);
  if (!rgb) return 0;
  return (
    0.2126 * linearChannel(rgb.r) + 0.7152 * linearChannel(rgb.g) + 0.0722 * linearChannel(rgb.b)
  );
}

export function contrastRatio(a: string, b: string): number {
  const left = relativeLuminance(a);
  const right = relativeLuminance(b);
  const lighter = Math.max(left, right);
  const darker = Math.min(left, right);
  return (lighter + 0.05) / (darker + 0.05);
}

// --- Spec reading ---------------------------------------------------------

export interface DesignSpecInput {
  product_md: string;
  design_md: string;
  design_json: string;
}

export interface DesignSpecResult {
  tokens: DesignModes;
  /** Implemented, but a spec that still works: e.g. an unknown extra key. */
  notes: string[];
  /** Display values the template needs beyond colours. */
  typography: { body: string; display: string };
  rounded: string;
  spacing: string;
}

/**
 * A spec that cannot be used at all. The four codes are what the endpoint
 * returns, so a caller can tell "you sent junk" from "your design is broken".
 */
function specError(code: string, message: string, field: string): AppError {
  return new AppError(code, message, 422, { fields: { [field]: message } });
}

export const specUnreadable = (message: string, field: string): AppError =>
  specError('spec_unreadable', message, field);
export const specIncomplete = (message: string, field: string): AppError =>
  specError('spec_incomplete', message, field);
export const specConflict = (message: string, field: string): AppError =>
  specError('spec_conflict', message, field);
export const specInvalid = (message: string, field: string): AppError =>
  specError('validation_failed', message, field);

/**
 * A CSS length as the design frontmatter writes it: a non-negative number with
 * one of the units a design actually uses. Anything else — `calc()`, `url()`,
 * a stray brace — is rejected rather than pasted into the site.
 */
const CSS_LENGTH = /^(?:0|(?:\d{1,3}(?:\.\d{1,3})?)(?:px|rem|em|%|vw|vh|ch))$/;

export function assertCssLength(value: string, path: string, field: string): void {
  if (!CSS_LENGTH.test(value.trim())) {
    throw specInvalid(`"${path}" is not a plain CSS length (number plus unit).`, field);
  }
}

/**
 * A font family name: letters, digits, spaces and the punctuation real family
 * names use (`system-ui`, `-apple-system`, `Bricolage Grotesque 2`). No `;`, no
 * brace, no parenthesis — a list of these cannot leave its declaration.
 */
const FONT_FAMILY = /^[A-Za-z0-9_-][A-Za-z0-9 ._-]{0,60}$/;

export function assertFontFamily(value: string, path: string, field: string): void {
  const parts = value.split(',');
  if (parts.length === 0 || parts.length > 8) {
    throw specInvalid(`"${path}" is not a usable font family list.`, field);
  }
  for (const raw of parts) {
    // A quoted family is what a multi-word name looks like in CSS, so the quotes
    // are stripped before the name itself is judged.
    const name = raw
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
      .trim();
    if (!FONT_FAMILY.test(name)) {
      throw specInvalid(`"${path}" contains a font name that is not a plain name.`, field);
    }
  }
}

/**
 * Reads the frontmatter of `DESIGN.md` into `dotted.path -> value`.
 *
 * The mapping is written by a design tool, so this is a tolerant reader and not
 * a YAML parser: nesting is followed by indentation, list items are skipped,
 * and an unknown key is simply never asked for. A stricter reader would reject
 * every spec a newer Impeccable writes.
 */
export function readFrontmatter(markdown: string): Map<string, string> {
  const lines = markdown.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    throw specUnreadable('DESIGN.md must start with a YAML frontmatter block.', 'design_md');
  }
  const out = new Map<string, string>();
  /** Keys on the way down: `[{indent: 0, key: 'typography'}, …]`. */
  const stack: Array<{ indent: number; key: string }> = [];
  let closed = false;
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') {
      closed = true;
      break;
    }
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
    const indent = /^\s*/.exec(line)![0].length;
    const match = /^\s*([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match as unknown as [string, string, string];
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const path = [...stack.map((entry) => entry.key), key].join('.');
    const value = rawValue.trim();
    if (value.length > 0) out.set(path, unquote(value));
    stack.push({ indent, key });
  }
  if (!closed) throw specUnreadable('The frontmatter of DESIGN.md is not closed.', 'design_md');
  return out;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

interface ColorMeta {
  canonical?: unknown;
}

/** Reads `extensions.colorMeta.<name>.canonical` without trusting its shape. */
function colorMetaOf(designJson: unknown): Record<string, ColorMeta> {
  if (typeof designJson !== 'object' || designJson === null || Array.isArray(designJson)) {
    throw specUnreadable('design.json must be a JSON object.', 'design_json');
  }
  const extensions = (designJson as { extensions?: unknown }).extensions;
  if (typeof extensions !== 'object' || extensions === null) {
    throw specIncomplete('design.json has no "extensions" object.', 'design_json');
  }
  const colorMeta = (extensions as { colorMeta?: unknown }).colorMeta;
  if (typeof colorMeta !== 'object' || colorMeta === null || Array.isArray(colorMeta)) {
    throw specIncomplete('design.json has no "extensions.colorMeta".', 'design_json');
  }
  return colorMeta as Record<string, ColorMeta>;
}

function readMode(
  colorMeta: Record<string, ColorMeta>,
  prefix: 'light' | 'dark',
  frontmatter: Map<string, string>,
): DesignTokens {
  const tokens = {} as DesignTokens;
  for (const key of DESIGN_TOKEN_KEYS) {
    const name = SPEC_NAMES[key];
    const specName = prefix === 'dark' ? `dark-${name}` : name;
    const entry = colorMeta[specName];
    if (!entry) {
      throw specIncomplete(
        `design.json is missing the colour "${specName}".`,
        `design_json.extensions.colorMeta.${specName}`,
      );
    }
    const canonical = entry.canonical;
    if (!isHexColour(canonical)) {
      throw specInvalid(
        `The colour "${specName}" is not a hex value.`,
        `design_json.extensions.colorMeta.${specName}.canonical`,
      );
    }
    // A spec whose two files disagree is not a design decision but a bug in
    // whatever wrote it; guessing which one is meant would publish the wrong
    // colours.
    const declared = frontmatter.get(`colors.${specName}`);
    if (declared !== undefined && isHexColour(declared)) {
      if (normalizeHex(declared) !== normalizeHex(canonical)) {
        throw specConflict(
          `DESIGN.md declares ${specName}=${declared}, design.json says ${canonical}.`,
          `design_md.colors.${specName}`,
        );
      }
    }
    tokens[key] = normalizeHex(canonical);
  }
  return tokens;
}

/** Readability of a token set; returns the failures instead of throwing. */
export function contrastProblems(tokens: DesignTokens): Array<{
  foreground: DesignTokenKey;
  background: DesignTokenKey;
  minimum: number;
  actual: number;
}> {
  const problems: Array<{
    foreground: DesignTokenKey;
    background: DesignTokenKey;
    minimum: number;
    actual: number;
  }> = [];
  for (const rule of DESIGN_CONTRAST_RULES) {
    const actual = contrastRatio(tokens[rule.foreground], tokens[rule.background]);
    if (actual + 1e-9 < rule.minimum) problems.push({ ...rule, actual });
  }
  return problems;
}

function scalarOf(frontmatter: Map<string, string>, key: string): string | null {
  const value = frontmatter.get(key);
  return value !== undefined && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Turns the three artifacts into tokens. Throws an `AppError` with one of the
 * four spec codes; returns warnings for anything that is merely surprising.
 */
export function readDesignSpec(input: DesignSpecInput): DesignSpecResult {
  const notes: string[] = [];

  const product = input.product_md ?? '';
  if (!product.includes(PRODUCT_MARKER)) {
    throw specIncomplete(
      'PRODUCT.md is missing the impeccable product schema marker.',
      'product_md',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(input.design_json ?? '');
  } catch {
    throw specUnreadable('design.json is not valid JSON.', 'design_json');
  }
  const schemaVersion = (parsed as { schemaVersion?: unknown }).schemaVersion;
  if (schemaVersion !== 2) {
    throw specIncomplete(
      `design.json must use schema v2, found ${String(schemaVersion)}.`,
      'design_json',
    );
  }

  const frontmatter = readFrontmatter(input.design_md ?? '');
  const colorMeta = colorMetaOf(parsed);
  const light = readMode(colorMeta, 'light', frontmatter);
  const dark = readMode(colorMeta, 'dark', frontmatter);

  for (const [mode, tokens] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    const problems = contrastProblems(tokens);
    if (problems.length > 0) {
      const first = problems[0]!;
      throw specInvalid(
        `The ${mode} palette is not readable: ${first.foreground} on ${first.background} has ` +
          `${first.actual.toFixed(2)}:1 instead of ${first.minimum}:1.`,
        `design_json.extensions.colorMeta.${
          mode === 'dark' ? `dark-${SPEC_NAMES[first.foreground]}` : SPEC_NAMES[first.foreground]
        }`,
      );
    }
  }

  const body = scalarOf(frontmatter, 'typography.body.fontFamily');
  const display = scalarOf(frontmatter, 'typography.display.fontFamily');
  if (!body || !display) {
    throw specIncomplete(
      'DESIGN.md must declare typography.body and typography.display font families.',
      'design_md',
    );
  }
  const rounded = scalarOf(frontmatter, 'rounded.sm');
  const spacing = scalarOf(frontmatter, 'spacing.md');
  if (!rounded || !spacing) {
    throw specIncomplete('DESIGN.md must declare rounded.sm and spacing.md.', 'design_md');
  }
  // These four values are pasted into the stylesheet of a delivered page, so
  // they are validated as CSS values and not as free text: a stray `}` would
  // otherwise let a spec inject arbitrary rules into a site a customer sees.
  assertCssLength(rounded, 'rounded.sm', 'rounded');
  assertCssLength(spacing, 'spacing.md', 'spacing');
  assertFontFamily(body, 'typography.body.fontFamily', 'typography');
  assertFontFamily(display, 'typography.display.fontFamily', 'typography');

  // Bundled font files are out of scope for this stage: a spec that names a
  // webfont is accepted, but the site must not fetch it.
  if (/\.woff2?\b|\bfont-face\b/i.test(input.design_md ?? '')) {
    notes.push('Webfont references are ignored; the site uses system stacks.');
  }

  return { tokens: { light, dark }, notes, typography: { body, display }, rounded, spacing };
}

/** Size guard, checked before parsing so a huge blob never reaches the JSON parser. */
export function assertSpecSizes(input: DesignSpecInput): void {
  const limits: Array<[keyof DesignSpecInput, number, string]> = [
    ['product_md', MAX_PRODUCT_MD, 'PRODUCT.md'],
    ['design_md', MAX_DESIGN_MD, 'DESIGN.md'],
    ['design_json', MAX_DESIGN_JSON, 'design.json'],
  ];
  let total = 0;
  for (const [field, limit, label] of limits) {
    const bytes = Buffer.byteLength(input[field] ?? '', 'utf8');
    total += bytes;
    if (bytes > limit) {
      throw specInvalid(`${label} is ${bytes} bytes, the limit is ${limit}.`, field);
    }
  }
  if (total > MAX_SPEC_TOTAL) {
    throw specInvalid(`The spec is ${total} bytes, the limit is ${MAX_SPEC_TOTAL}.`, 'design_json');
  }
}

/** Typography and shape a design also decides; the layout reads them by name. */
export interface DesignShape {
  display: string;
  body: string;
  radius: string;
}

/**
 * The template's own shape, copied from the `:root` block that used to sit in
 * `site.css`. With these values a build without a design spec writes exactly
 * the custom properties the template declared before, so an unchanged website
 * renders unchanged.
 */
export const DEFAULT_DESIGN_SHAPE: DesignShape = {
  display: "'Bricolage Grotesque', system-ui, sans-serif",
  body: "'Schibsted Grotesk', system-ui, sans-serif",
  radius: '3px',
};

/**
 * The CSS custom properties a build writes into `src/styles/design.css`.
 *
 * Colours and typography live here, layout constants (`--measure`, `--gutter`,
 * `--mono`) stay in `site.css`: a design may change what a site looks like, not
 * how wide its body text is. With the default shape the values are exactly the
 * ones `site.css` declared before this file existed.
 */
export function designCss(tokens: DesignModes, shape: DesignShape = DEFAULT_DESIGN_SHAPE): string {
  const block = (mode: DesignTokens, indent: string): string => {
    const colours = DESIGN_TOKEN_KEYS.map((key) => `${indent}--${CSS_NAMES[key]}: ${mode[key]};`);
    if (indent === '  ') {
      colours.push(
        `${indent}--radius: ${shape.radius};`,
        `${indent}--display: ${shape.display};`,
        `${indent}--body: ${shape.body};`,
      );
    }
    return colours.join('\n');
  };
  return [
    ':root {',
    block(tokens.light, '  '),
    '}',
    '',
    '@media (prefers-color-scheme: dark) {',
    '  :root {',
    block(tokens.dark, '    '),
    '  }',
    '}',
    '',
  ].join('\n');
}

const CSS_NAMES: Record<DesignTokenKey, string> = {
  paper: 'paper',
  paperRaised: 'paper-raised',
  surface: 'surface',
  ink: 'ink',
  inkSoft: 'ink-soft',
  inkMuted: 'ink-muted',
  line: 'line',
  lineStrong: 'line-strong',
  cobalt: 'cobalt',
  cobaltDeep: 'cobalt-deep',
  signal: 'signal',
  good: 'good',
  warn: 'warn',
  bad: 'bad',
};

/**
 * The template's own palette: the `:root` block that used to sit at the top of
 * `site.css`. A build without a spec writes exactly this, so a site that never
 * had a design looks byte-identical to before.
 */
export const DEFAULT_DESIGN_TOKENS: DesignModes = {
  light: {
    paper: '#f2efe7',
    paperRaised: '#faf8f2',
    surface: '#ffffff',
    ink: '#12161a',
    inkSoft: '#454c52',
    inkMuted: '#5f676d',
    line: '#ddd7c8',
    lineStrong: '#b9b2a0',
    cobalt: '#1e3bff',
    cobaltDeep: '#1428b8',
    signal: '#ff5a1f',
    good: '#0b7a53',
    warn: '#7a4a00',
    bad: '#bb2d1e',
  },
  dark: {
    paper: '#0d1013',
    paperRaised: '#14181c',
    surface: '#171c21',
    ink: '#eef0ea',
    inkSoft: '#b5bcc2',
    inkMuted: '#98a1a8',
    line: '#262c31',
    lineStrong: '#3b434a',
    cobalt: '#6d84ff',
    cobaltDeep: '#4b62ff',
    signal: '#ff7a45',
    good: '#3ddb9f',
    warn: '#f0b447',
    bad: '#ff6b57',
  },
};

export const DEFAULT_DESIGN_CSS = designCss(DEFAULT_DESIGN_TOKENS);
