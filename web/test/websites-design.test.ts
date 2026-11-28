import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canEditDesign, designCssExcerpt } from '../src/lib/websites.ts';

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
