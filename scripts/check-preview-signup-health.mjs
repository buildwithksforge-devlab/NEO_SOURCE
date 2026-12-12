const origin = "https://neo-preview.neo-hospitality.workers.dev";
const probes = [
  { route: "/auth", validate: async (response) => /name="neo-build-id" content="[0-9a-f]{16}"/.test(await response.text()) },
  { route: "/api/public/signup-readiness", validate: async (response) => (await response.json()).ok === true },
];

async function check({ route, validate }) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    try {
      const response = await fetch(`${origin}${route}`, { signal: AbortSignal.timeout(10_000), redirect: "error" });
      if (response.ok && await validate(response)) {
        console.info(`${route} passed in ${Date.now() - started} ms`);
        return true;
      }
      console.error(`${route} attempt ${attempt} failed (HTTP ${response.status})`);
    } catch {
      console.error(`${route} attempt ${attempt} timed out or returned an incompatible response`);
    }
    if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  return false;
}

if (!(await Promise.all(probes.map(check))).every(Boolean)) process.exitCode = 1;
