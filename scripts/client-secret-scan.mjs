import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.argv[2] || '.output/public';
const sentinelNames = ["NEO_SECRET_LEAK_SENTINEL", "SUPABASE_SERVICE_ROLE_KEY",
  "LOVABLE_API_KEY", "OPENAI_API_KEY", "MPESA_CONSUMER_KEY", "MPESA_CONSUMER_SECRET",
  "MPESA_PASSKEY", "NEO_CONNECTOR_CARD_TERMINAL_API_KEY", "NEO_CONNECTOR_QR_API_KEY"];
const sentinels = sentinelNames.flatMap((name) =>
  process.env[name] ? [{ name, value: Buffer.from(process.env[name]) }] : []);

if (!sentinels.length) {
  console.error('Set at least one non-production secret sentinel before running this check.');
  process.exit(2);
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

try {
  const files = await walk(root);
  const hits = [];
  for (const file of files) {
    const info = await stat(file);
    if (info.size > 20 * 1024 * 1024) continue;
    const buf = await readFile(file);
    for (const { name, value } of sentinels) {
      if (buf.includes(value)) hits.push({ file, name });
    }
  }

  if (hits.length) {
    console.error('CLIENT SECRET LEAK DETECTED. Sentinel found in public build output:');
    for (const { name, file } of hits) console.error(`- ${name} in ${file}`);
    process.exit(1);
  }

  console.log(`Client secret boundary PASS: ${sentinels.length} sentinels checked across ${files.length} public build files.`);
} catch (error) {
  console.error(`Unable to scan ${root}:`, error?.message || error);
  process.exit(1);
}
