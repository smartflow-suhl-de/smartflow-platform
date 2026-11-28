import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canEditDesign,
  canPreview,
  deliveryUrlState,
  designCssExcerpt,
  fieldIssues,
  previewState,
} from '../src/lib/websites.ts';

/**
 * The design card is the only place a design version is entered, so the two
 * rules it depends on are checked here: who may write, and what the panel shows
 * of the generated stylesheet.
 */
describe('design card rules', () => {
  it('offers a design only to the roles the API accepts', () => {
    assert.equal(canEditDesign('tenant_admin'), true);
    assert.equal(canEditDesign('operator'), true);
    // An employee works on a website but does not decide how it looks; the API
    // answers 403 for exactly this, so the panel must not offer the fields.
    assert.equal(canEditDesign('employee'), false);
    assert.equal(canEditDesign(''), false);
    assert.equal(canEditDesign('admin'), false);
  });

  it('shows the light-mode properties of a generated stylesheet', () => {
    const css = [
      ':root {',
      '  --paper: #f2efe7;',
      '  --ink: #12161a;',
      '}',
      '',
      '@media (prefers-color-scheme: dark) {',
      '  :root {',
      '    --paper: #0d1013;',
      '  }',
      '}',
      '',
    ].join('\n');
    const excerpt = designCssExcerpt(css);
    assert.equal(excerpt, [':root {', '  --paper: #f2efe7;', '  --ink: #12161a;', '}'].join('\n'));
    // The dark block is the same decision twice and only makes the excerpt long.
    assert.ok(!excerpt.includes('prefers-color-scheme'));
    assert.equal(designCssExcerpt('body { color: red; }'), '');
  });
});

describe('delivery url and preview in the panel', () => {
  it('offers a preview only for a finished build', () => {
    // The API answers 409 for anything else, so the button would only produce an
    // error the person cannot act on.
    assert.equal(canPreview({ status: 'ok' }), true);
    assert.equal(canPreview({ status: 'failed' }), false);
    assert.equal(canPreview({ status: 'running' }), false);
    assert.equal(canPreview(null), false);
  });

  it('shows the address with its condition instead of a dead link', () => {
    // A site gets an address when it is created but answers only after approval
    // or go-live; the card has to say which of the two it is.
    assert.equal(deliveryUrlState({ url: 'https://smf-abc.nodes.example/' }), 'ready');
    assert.equal(deliveryUrlState({ url: null }), 'missing');
    assert.equal(deliveryUrlState({ url: '' }), 'missing');
  });

  it('does not offer a preview link for a local variant', () => {
    // `static` sites are served on loopback by design, so the API mints no
    // preview URL and answers 409. An enabled button that always fails reads as
    // "your build is broken".
    assert.equal(previewState({ status: 'ok' }), 'ready');
    assert.equal(previewState({ status: 'ok' }, { deployTarget: 'tailscale' }), 'ready');
    assert.equal(previewState({ status: 'failed' }), 'needs-build');
    assert.equal(previewState(null), 'needs-build');
    assert.equal(previewState({ status: 'ok' }, { deployTarget: 'static' }), 'local-only');
    assert.equal(previewState(null, { deployTarget: 'static' }), 'local-only');
  });

  it('explains a missing address differently for a local variant', () => {
    // "Not published yet" would promise an address that will never exist.
    assert.equal(deliveryUrlState({ url: null, deploy_target: 'static' }), 'local-only');
    assert.equal(deliveryUrlState({ url: null, deploy_target: 'tailscale' }), 'missing');
    assert.equal(deliveryUrlState({ url: null }), 'missing');
    assert.equal(
      deliveryUrlState({ url: 'https://smf-abc.nodes.example/', deploy_target: 'static' }),
      'ready',
    );
  });

  it('keeps the measurement of a rejected spec', () => {
    const issues = fieldIssues({
      'design_json.extensions.colorMeta.ink':
        'The light palette is not readable: ink on paper has 1.31:1 instead of 12:1.',
      design_md: 'DESIGN.md must declare rounded.sm and spacing.md.',
    });
    assert.equal(issues.length, 2);
    assert.equal(issues[0]!.field, 'design_json.extensions.colorMeta.ink');
    assert.match(issues[0]!.message, /1\.31:1/);
    assert.equal(fieldIssues({}).length, 0);
  });
});
