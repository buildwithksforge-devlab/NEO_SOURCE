export function resolveIsolatedScaleTarget(env) {
  const required = (name) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing required environment variable: ${name}`);
    return value;
  };

  if (env.NEO_SCALE_MODE !== 'isolated') {
    throw new Error('Refusing load: set NEO_SCALE_MODE=isolated for a dedicated non-production project.');
  }

  const origin = required('NEO_SCALE_TARGET_ORIGIN');
  const allowedHost = required('NEO_SCALE_ALLOWED_HOST').toLowerCase();
  const productionSupabase = new URL(required('NEO_SCALE_PRODUCTION_SUPABASE_ORIGIN'));
  const productionSiteValues = required('NEO_SCALE_PRODUCTION_SITE_ORIGINS')
    .split(',').map((value) => value.trim()).filter(Boolean);
  if (productionSiteValues.length === 0) throw new Error('Refusing load: at least one production site origin is required.');
  const productionSites = productionSiteValues.map((value) => new URL(value));
  const target = new URL(origin);

  if (target.protocol !== 'https:' || target.username || target.password || (target.port && target.port !== '443') || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('Refusing load: target must be an HTTPS origin without credentials, path, query, or fragment.');
  }
  if (productionSupabase.protocol !== 'https:' || productionSites.some((site) => site.protocol !== 'https:' || site.username || site.password || site.pathname !== '/' || site.search || site.hash)) {
    throw new Error('Refusing load: production guard values must be HTTPS origins without credentials, path, query, or fragment.');
  }
  if (target.hostname.toLowerCase() !== allowedHost) {
    throw new Error('Refusing load: target host does not match NEO_SCALE_ALLOWED_HOST.');
  }
  if (target.origin === productionSupabase.origin) {
    throw new Error('Refusing load: target matches the configured production Supabase origin.');
  }
  if (productionSites.some((site) => target.origin === site.origin)) {
    throw new Error('Refusing load: target matches a configured production application origin.');
  }
  if (/\.(workers\.dev|lovable\.app)$/i.test(target.hostname)) {
    throw new Error('Refusing load: published application hosts are not valid database benchmark targets.');
  }

  return target;
}
