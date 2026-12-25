import { Client } from "pg";
import { expect, it } from "vitest";
import { parseLocalTestConnection } from "../../src/db/local-test-connection";
import { initializeSettings } from "../../scripts/company-settings";
import { createCompanySettingsStore } from "../../src/company-settings-store";

it.runIf(process.env.RUN_LOCAL_SETTINGS_TESTS === "true")("checks real settings grants, initialization and forced tenant isolation", async () => {
  const url = parseLocalTestConnection(process.env.DATABASE_URL_LOCAL_TEST);
  if (url.search || url.pathname !== "/learn_mcp_step07_test") throw Error("Unexpected test target");
  const db = new Client({ host: url.hostname, port: Number(url.port || 5432),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    database: "learn_mcp_step07_test", ssl: false });
  await db.connect();
  try {
    await db.query("BEGIN");
    const entry = { orgId: "settings-a", currency: "PKR", timezone: "Asia/Karachi",
      tier: "shared", databaseBinding: "HYPERDRIVE", createdAt: 1, updatedAt: 1, status: "active" } as const;
    const tenant = async (id: string) => db.query("SELECT set_config('app.tenant_id', $1, true)", [id]);
    const denied = async (sql: string, code = "42501") => {
      await db.query("SAVEPOINT refused");
      await expect(db.query(sql)).rejects.toMatchObject({ code });
      await db.query("ROLLBACK TO refused");
    };
    expect((await db.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid='sales.company_settings'::regclass")).rows)
      .toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    // An independent, transaction-only writer proves WITH CHECK even for
    // a role with INSERT and key UPDATE. The connector never gets either.
    await db.query("CREATE ROLE local_settings_probe NOLOGIN NOSUPERUSER NOBYPASSRLS");
    await db.query("GRANT USAGE ON SCHEMA sales TO local_settings_probe");
    await db.query("GRANT SELECT, INSERT, UPDATE ON sales.company_settings TO local_settings_probe");
    await db.query("SET LOCAL ROLE local_settings_probe");
    await denied("INSERT INTO sales.company_settings(org_id,currency,timezone) VALUES ('settings-b','USD','UTC')");
    await tenant(entry.orgId);
    await denied("INSERT INTO sales.company_settings(org_id,currency,timezone) VALUES ('settings-b','USD','UTC')");
    await db.query("RESET ROLE");
    expect(await initializeSettings(db, entry, false)).toBe("missing");
    expect(await initializeSettings(db, entry, true)).toBe("matched");
    expect(await initializeSettings(db, { ...entry, currency: "USD" }, true)).toBe("diverged");
    await db.query("SET LOCAL ROLE local_settings_probe");
    await denied("UPDATE sales.company_settings SET org_id='settings-b'");
    await db.query("RESET ROLE");
    await tenant("settings-b");
    expect(await initializeSettings(db, { ...entry, orgId: "settings-b", currency: "EUR" }, true)).toBe("matched");
    const timestamp = async () => (await db.query(
      "SELECT updated_at::text AS stamp FROM sales.company_settings WHERE org_id='settings-a'")).rows[0].stamp;
    await tenant(entry.orgId);
    const originalStamp = await timestamp();
    await tenant("");
    await db.query("SET LOCAL ROLE mcp_connector");
    expect((await db.query("SELECT org_id FROM sales.company_settings")).rows).toEqual([]);
    expect((await db.query("UPDATE sales.company_settings SET currency='EUR'")).rowCount).toBe(0);
    await tenant(entry.orgId);
    expect((await db.query("SELECT org_id FROM sales.company_settings")).rows).toEqual([{ org_id: entry.orgId }]);
    expect((await db.query("UPDATE sales.company_settings SET currency='USD' WHERE org_id='settings-b'")).rowCount).toBe(0);
    for (const assignment of ["org_id='settings-b'", "updated_at=now()"]) {
      await denied("UPDATE sales.company_settings SET " + assignment);
    }
    await denied("DELETE FROM sales.company_settings");
    await denied("INSERT INTO sales.company_settings(org_id,currency,timezone) VALUES ('x','USD','UTC')");
    await denied("SELECT updated_at FROM sales.company_settings");
    for (const assignment of ["currency='ZZZ'", "timezone='Mars/Olympus'", "sales_threshold=-1",
      "sales_threshold=1.001", "sales_threshold='NaN'", "fiscal_year_start='02-29'", "fiscal_year_start='04-31'"]) {
      await denied("UPDATE sales.company_settings SET " + assignment, "23514");
    }
    for (const table of ["sales.customers","sales.categories","sales.products","sales.orders",
      "sales.order_items","sales.source_line_registry","sales.unallocated_order_lines",
      "sales_2nf.order_lines","sales_2nf.line_products"]) {
      await denied("DELETE FROM " + table);
      await denied("UPDATE " + table + " SET org_id='other'");
      await denied("INSERT INTO " + table + " DEFAULT VALUES");
    }
    const guard = { prepare: () => ({ bind: () => ({ first: async () => ({}) }) }) } as unknown as D1Database;
    const store = createCompanySettingsStore(guard, entry, work => work(db));
    expect(await store.get(entry.orgId)).toEqual({ currency: "PKR", timezone: entry.timezone,
      fiscalYearStart: "01-01", salesThreshold: "0.00" });
    const patch = { currency: "USD", timezone: "UTC", fiscalYearStart: "07-01", salesThreshold: "9999999999999999.99" };
    expect(await store.update(entry.orgId, patch, { roleSnapshot: "admin", membershipId: "m", userId: "u" }))
      .toEqual({ ok: true, settings: patch });
    await tenant("settings-b");
    expect((await db.query("SELECT currency FROM sales.company_settings")).rows).toEqual([{ currency: "EUR" }]);
    await db.query("RESET ROLE");
    await tenant(entry.orgId);
    expect(await timestamp()).not.toBe(originalStamp);
  } finally {
    try { await db.query("ROLLBACK"); } finally { await db.end(); }
  }
}, 60000);
