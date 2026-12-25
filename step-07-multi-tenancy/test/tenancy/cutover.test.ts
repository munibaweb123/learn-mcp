import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { createAuthFixture, signInCookie } from "../helpers/auth-fixtures";
import { setFreeze } from "./freeze";

const db = env.AUTH_DB;
const count = () => db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name GLOB 'cutover_*'").first("n");

it("rolls back incomplete DDL and refuses direct and implicit replacement writes", async () => {
  const user = await createAuthFixture();
  await db.prepare("INSERT INTO tenants VALUES ('reserved','shared','HYPERDRIVE','provisioning',1,1)").run();
  await expect(setFreeze(true, true)).rejects.toThrow(/deliberately_missing/);
  expect(await count()).toBe(0);
  await setFreeze(true);
  await expect(setFreeze(false, true)).rejects.toThrow(/deliberately_missing/);
  expect(await count()).toBe(6);
  const org = "organization(id,name,slug,createdAt)";
  const row = "SELECT id,name,slug,createdAt FROM organization";
  const registry = "tenants SELECT * FROM tenants";
  for (const query of [
    "UPDATE organization SET currency='USD'",
    "UPDATE organization SET timezone='UTC'",
    "UPDATE organization SET id='changed'",
    "UPDATE OR REPLACE organization SET slug='changed'",
    "DELETE FROM organization",
    `INSERT INTO ${org} VALUES ('reserved','X','fresh',1)`,
    "INSERT INTO organization(id,name,slug,createdAt,currency) VALUES ('new','X','fresh',1,'USD')",
    `REPLACE INTO ${org} ${row}`,
    `INSERT OR REPLACE INTO ${org} SELECT 'new',name,slug,1 FROM organization`,
    "REPLACE INTO organization(rowid,id,name,slug,createdAt) SELECT rowid,'new',name,'fresh',1 FROM organization",
    "REPLACE INTO organization(id,name,slug,createdAt,isPersonal,personalOwnerId) SELECT 'new',name,'fresh',1,1,personalOwnerId FROM organization",
    `INSERT INTO ${org} ${row} WHERE true ON CONFLICT(id) DO UPDATE SET timezone='UTC'`,
    "UPDATE tenants SET status='closed'",
    "INSERT INTO tenants VALUES ('new','shared','HYPERDRIVE','active',1,1)",
    "DELETE FROM tenants",
    `REPLACE INTO ${registry}`,
    `INSERT INTO ${registry} WHERE true ON CONFLICT(org_id) DO UPDATE SET status='closed'`,
  ]) await expect(db.prepare(query).run(), query).rejects.toThrow(/cutover freeze/);
  expect(await signInCookie(user)).toBeTruthy();
  await setFreeze(false);
  expect(await count()).toBe(0);
  await db.prepare("UPDATE organization SET timezone='UTC'").run();
  await db.prepare("DELETE FROM tenants WHERE org_id='reserved'").run();
});
