// Runs before commands that can wipe or rewrite a database (see package.json).
// Refuses unless the configured database is on this computer.
import 'dotenv/config';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'db', 'host.docker.internal']);
for (const name of ['DATABASE_URL', 'DIRECT_URL']) {
  const url = process.env[name];
  if (!url) continue;
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // An unreadable address is treated as not local.
  }
  if (!LOCAL.has(host) && process.env.ALLOW_LIVE_DATABASE !== 'true') {
    console.error(`\nStopped: ${name} is the LIVE database, and this command can destroy data.`);
    console.error('Point server/.env at a local database first.\n');
    process.exit(1);
  }
}
