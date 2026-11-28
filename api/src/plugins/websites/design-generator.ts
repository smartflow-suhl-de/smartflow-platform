import {
  DEFAULT_DESIGN_SHAPE,
  DEFAULT_DESIGN_TOKENS,
  designCss,
  type DesignModes,
  type DesignShape,
  type DesignSpecResult,
} from './design-tokens.ts';

/**
 * Turning a design spec into build files.
 *
 * The build does not generate a website; it copies this repository's template
 * and writes three small files into the copy. That keeps the generator
 * deterministic (same spec, same bytes) and keeps the template reviewable:
 * layouts stay hand-written, only their variables change.
 */

export interface DesignOverlay {
  /** `src/styles/design.css` — the custom properties the layout reads. */
  css: string;
  /** `src/generated/design.json` — what the layout needs beyond colours. */
  designJson: string;
  /** `content/design.json` — the values a page may render as text. */
  contentJson: string;
}

/** Paths inside a build's source copy; the worker writes exactly these. */
export const DESIGN_CSS_PATH = ['src', 'styles', 'design.css'] as const;
export const DESIGN_JSON_PATH = ['src', 'generated', 'design.json'] as const;
export const DESIGN_CONTENT_PATH = ['content', 'design.json'] as const;

export interface DesignMeta {
  typography: { body: string; display: string };
  rounded: string;
  spacing: string;
}

/**
 * The template's own values. Kept next to the default palette so a site that
 * never had a spec renders exactly like the template did before design specs
 * existed (system stacks, 3px corners, 12px rhythm).
 */
export const DEFAULT_DESIGN_META: DesignMeta = {
  typography: {
    body: "'Schibsted Grotesk', system-ui, sans-serif",
    display: "'Bricolage Grotesque', system-ui, sans-serif",
  },
  rounded: '3px',
  spacing: '12px',
};

/** JSON with a stable key order and a final newline: byte-identical per spec. */
function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Builds the three files. `spec` is `null` for a site without a design spec,
 * which yields the template defaults unchanged.
 */
export function buildDesignOverlay(spec: DesignSpecResult | null): DesignOverlay {
  const tokens: DesignModes = spec ? spec.tokens : DEFAULT_DESIGN_TOKENS;
  const meta: DesignMeta = spec
    ? {
        typography: systemStack(spec.typography),
        rounded: spec.rounded,
        spacing: spec.spacing,
      }
    : DEFAULT_DESIGN_META;

  const shape: DesignShape = spec
    ? { ...systemStack(spec.typography), radius: spec.rounded }
    : DEFAULT_DESIGN_SHAPE;

  return {
    css: designCss(tokens, shape),
    designJson: stableJson({
      // Versioned so a later stage can add fields without breaking an old build.
      schema: 1,
      typography: { body: meta.typography.body, display: meta.typography.display },
      rounded: meta.rounded,
      spacing: meta.spacing,
      colors: {
        light: tokens.light,
        dark: tokens.dark,
      },
    }),
    contentJson: stableJson({
      // Only labels: a design has no copy, and inventing text here would put
      // words in a customer's mouth.
      kicker: 'Startseite',
      ctaLabel: 'Kontakt aufnehmen',
    }),
  };
}

/**
 * A spec names fonts as a CSS stack. Bundling font files is out of scope, so
 * every named family is kept but guaranteed to end in a system fallback: a site
 * must never wait for a font it cannot load.
 */
function systemStack(fonts: { body: string; display: string }): {
  body: string;
  display: string;
} {
  const withFallback = (value: string): string => {
    const trimmed = value.trim();
    const fallback = /sans-serif|serif|monospace|system-ui/i.test(trimmed);
    return fallback ? trimmed : `${trimmed}, system-ui, sans-serif`;
  };
  return { body: withFallback(fonts.body), display: withFallback(fonts.display) };
}
