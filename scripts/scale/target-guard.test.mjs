import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveIsolatedScaleTarget } from './target-guard.js';

const safeEnv = {
  NEO_SCALE_MODE: 'isolated',
  NEO_SCALE_TARGET_ORIGIN: 'https://stage-example.supabase.co',
  NEO_SCALE_ALLOWED_HOST: 'stage-example.supabase.co',
  NEO_SCALE_PRODUCTION_SUPABASE_ORIGIN: 'https://live-example.supabase.co',
  NEO_SCALE_PRODUCTION_SITE_ORIGINS: 'https://neo-preview.neo-hospitality.workers.dev,https://horizon-prime-os.lovable.app',
};

test('accepts an explicitly allowlisted isolated HTTPS database origin', () => {
  assert.equal(resolveIsolatedScaleTarget(safeEnv).origin, 'https://stage-example.supabase.co');
});

test('refuses unless isolation mode is explicit', () => {
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_MODE: 'production' }), /NEO_SCALE_MODE=isolated/);
});

test('refuses a target that does not match the exact host allowlist', () => {
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_TARGET_ORIGIN: 'https://other.supabase.co' }), /does not match/);
});

test('requires nonempty production origin guards', () => {
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_PRODUCTION_SITE_ORIGINS: ',, ' }), /at least one production site origin/);
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_PRODUCTION_SUPABASE_ORIGIN: 'http://live-example.supabase.co' }), /production guard values must be HTTPS/);
});

test('refuses configured production Supabase and app origins', () => {
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_TARGET_ORIGIN: safeEnv.NEO_SCALE_PRODUCTION_SUPABASE_ORIGIN, NEO_SCALE_ALLOWED_HOST: 'live-example.supabase.co' }), /production Supabase/);
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_TARGET_ORIGIN: 'https://neo-preview.neo-hospitality.workers.dev', NEO_SCALE_ALLOWED_HOST: 'neo-preview.neo-hospitality.workers.dev' }), /configured production application/);
});

test('refuses application hosts, non-HTTPS URLs, and URL paths', () => {
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_TARGET_ORIGIN: 'https://test.workers.dev', NEO_SCALE_ALLOWED_HOST: 'test.workers.dev' }), /published application hosts/);
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_TARGET_ORIGIN: 'http://stage-example.supabase.co' }), /HTTPS origin/);
  assert.throws(() => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_TARGET_ORIGIN: 'https://stage-example.supabase.co/rest/v1' }), /without credentials, path/);
});

test('does not disclose URL credentials in validation errors', () => {
  assert.throws(
    () => resolveIsolatedScaleTarget({ ...safeEnv, NEO_SCALE_TARGET_ORIGIN: 'https://user:private-value@stage-example.supabase.co' }),
    (error) => error.message.includes('without credentials') && !error.message.includes('private-value'),
  );
});
