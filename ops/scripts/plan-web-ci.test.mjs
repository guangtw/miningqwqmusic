import test from 'node:test';
import assert from 'node:assert/strict';
import { browserPlan } from './plan-web-ci.mjs';

test('uses full coverage when a baseline is missing or the diff is empty', () => {
  assert.equal(browserPlan(null), 'full');
  assert.equal(browserPlan([]), 'full');
});

test('only skips the browser for exclusively Markdown documentation', () => {
  assert.equal(browserPlan(['README.md', 'docs/release-workflow.md']), 'none');
  assert.equal(browserPlan(['docs/mining-spatial/sha256.json']), 'full');
});

test('stylesheet-only changes select smoke, with optional documentation', () => {
  assert.equal(browserPlan(['src/frontend/styles/stage.css', 'docs/stage.md']), 'smoke');
  assert.equal(browserPlan(['src/frontend/styles/stage.css', 'src/frontend/components/Immersive.tsx']), 'full');
});

test('changes to runtime, dependencies, fixtures and verification always select full', () => {
  for (const path of ['src/frontend/player.ts', 'app/api/account/route.ts', 'desktop/harmonyos/X.ets',
    'package-lock.json', 'tests/e2e/immersive.spec.ts', '.github/workflows/ci.yml', 'ops/scripts/publish-echo.mjs']) {
    assert.equal(browserPlan([path]), 'full', path);
  }
});
