import { env } from "cloudflare:workers";

export async function setFreeze(install: boolean, fail = false) {
  const scripts = env as unknown as { CUTOVER_INSTALL: string[], CUTOVER_REMOVE: string[] };
  const sql = install ? scripts.CUTOVER_INSTALL : scripts.CUTOVER_REMOVE;
  const batch = sql.map(query => env.AUTH_DB.prepare(query));
  if (fail) batch.push(env.AUTH_DB.prepare("DROP TRIGGER deliberately_missing"));
  await env.AUTH_DB.batch(batch);
}
