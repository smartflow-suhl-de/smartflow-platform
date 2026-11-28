import type { WebsiteApproval, WebsiteBuildStatus, WebsiteStatus } from './types';

/**
 * Presentation rules for the website views, kept out of the components so they
 * can be tested without a render pass.
 */

export function siteStatusTone(status: WebsiteStatus): 'good' | 'warn' | 'bad' {
  if (status === 'live') return 'good';
  if (status === 'failed') return 'bad';
  return 'warn';
}

export function approvalStateTone(
  state: WebsiteApproval['state'],
): 'good' | 'warn' | 'bad' | 'neutral' {
  if (state === 'approved') return 'good';
  if (state === 'open') return 'warn';
  if (state === 'changes') return 'bad';
  return 'neutral';
}

export function formatBuildDuration(ms: number, locale: 'de' | 'en' = 'de'): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 60_000) {
    const seconds = (ms / 1000).toFixed(1).replace('.', locale === 'de' ? ',' : '.');
    return `${seconds} s`;
  }
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}:${String(seconds).padStart(2, '0')} min`;
}

/**
 * A build may go live only when it succeeded and the client approved exactly
 * that build. The server enforces the same rule; this is what the button shows.
 */
export function buildApproved(build: { id: string } | null, approvals: WebsiteApproval[]): boolean {
  if (!build) return false;
  return approvals.some((entry) => entry.build_id === build.id && entry.state === 'approved');
}

export function canPublish(
  role: string,
  build: { id: string; status: WebsiteBuildStatus } | null,
  approvals: WebsiteApproval[],
  options: { requireApproval?: boolean; released?: boolean } = {},
): boolean {
  if (role !== 'tenant_admin') return false;
  if (!build || build.status !== 'ok') return false;
  // A build that already has a release would hit the unique index on re-publish.
  if (options.released === true) return false;
  if (options.requireApproval === false) return true;
  return buildApproved(build, approvals);
}

/**
 * Who may change a design. A design decides how a customer's site looks, so it
 * belongs to the people who own that decision; the server enforces the same
 * rule, this is only what the panel offers.
 */
export function canEditDesign(role: string): boolean {
  return role === 'tenant_admin' || role === 'operator';
}

/**
 * The visible part of a generated stylesheet: the light-mode custom properties.
 * The excerpt is what the panel shows under "Erzeugte Dateien", and it must be
 * short — the dark-mode block is the same decision twice.
 */
export function designCssExcerpt(css: string, maxLines = 8): string {
  const lines = css.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === ':root {');
  if (start === -1) return '';
  const out: string[] = [];
  for (const line of lines.slice(start, start + maxLines + 1)) {
    out.push(line);
    if (out.length > 1 && line.trim() === '}') break;
  }
  return out.join('\n');
}

/**
 * Whether the panel can offer a preview link.
 *
 * The API mints a preview for a finished build only, so the button that asks for
 * one must not appear before there is something to look at.
 */
export function canPreview(build: { status: WebsiteBuildStatus } | null): boolean {
  return build?.status === 'ok';
}

/**
 * What the preview button can do, and why not when it cannot.
 *
 * A finished build is necessary but not enough: a `static` site is served by
 * this API process on loopback only, so the API mints no preview URL for it and
 * answers 409. An enabled button that always fails tells the reader their build
 * is broken, so the deployment target decides here as well.
 */
export function previewState(
  build: { status: WebsiteBuildStatus } | null,
  options: { deployTarget?: string | null } = {},
): 'ready' | 'needs-build' | 'local-only' {
  if (options.deployTarget === 'static') return 'local-only';
  return canPreview(build) ? 'ready' : 'needs-build';
}

/**
 * What the delivery address card says.
 *
 * A site has an address before it answers anything: it answers after an approval
 * or a published release. Showing the address without that note invites a click
 * on a 404 the panel caused.
 *
 * `static` is the second case this has to get right: such a site is served on
 * loopback by design, the API answers `null` on purpose, and "not published yet"
 * would be a false explanation for an address that will never exist.
 */
export function deliveryUrlState(site: {
  url: string | null;
  deploy_target?: string | null;
}): 'ready' | 'missing' | 'local-only' {
  if (site.url !== null && site.url !== '') return 'ready';
  if (site.deploy_target === 'static') return 'local-only';
  return 'missing';
}

/**
 * One line per field error the API returned.
 *
 * `validation_failed` alone ("check the highlighted fields") throws away the
 * measurement the server computed, such as "ink on paper has 1.31:1 instead of
 * 12:1" — which is the only part that helps someone fix their spec.
 */
export function fieldIssues(fields: Record<string, string>): Array<{
  field: string;
  message: string;
}> {
  return Object.entries(fields).map(([field, message]) => ({ field, message }));
}
