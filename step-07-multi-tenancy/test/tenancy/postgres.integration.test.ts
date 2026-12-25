import { createSalesStore } from "../../src/sales-store";
﻿import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { setTenantContext, shouldRunRlsSuite, withRlsTestClient, withRlsTransaction } from "../helpers/rls-test-database";

it.runIf(shouldRunRlsSuite())("PostgreSQL hides a guessed order even without the tenant WHERE clause", async () => {
  await withRlsTestClient({}, async client => {
    if (!client) throw Error("Missing local RLS client");
    await withRlsTransaction(client, async tx => {
      expect((await tx.query(readFileSync("scripts/cutover/verify-rls.sql", "utf8"))).rows).toEqual([]);
      // Deliberately remove only the tenant filter from the real tool SQL.
      const broken = createSalesStore({
        query(sql) {
          const unscoped = sql.replace("WHERE o.org_id = $1", "");
          expect(unscoped).not.toBe(sql);
          return tx.query(unscoped);
        },
      });
      const revenue = (org: string) => broken.answerBusinessQuestion(org, "monthly_revenue", { limit: 5 });
      await setTenantContext(tx, "demo-company");
      expect((await revenue("demo-company")).rowCount).toBeGreaterThan(0);
      await setTenantContext(tx, "probe-a");
      expect((await revenue("probe-a")).rows).toEqual([]);
      for (const id of ["probe-a", "probe-b"]) {
        await setTenantContext(tx, id);
        await tx.query(`WITH customer AS (
          INSERT INTO sales.customers(org_id,email_key,display_name,city)
          VALUES ($1,$1 || '@example.test','Probe','Lahore') RETURNING customer_id)
          INSERT INTO sales.orders(org_id,order_id,order_date,customer_id)
          SELECT $1,$2,'2026-01-01',customer_id FROM customer`, [id, "ORD-" + id]);
      }
      for (const id of ["probe-a", "probe-b"]) {
        await setTenantContext(tx, id);
        expect((await tx.query("SELECT order_id FROM sales.orders")).rows)
          .toEqual([{ order_id: "ORD-" + id }]);
        expect((await tx.query("SELECT order_id FROM sales.orders WHERE order_id=$1",
          [id === "probe-a" ? "ORD-probe-b" : "ORD-probe-a"])).rows).toEqual([]);
      }
    });
  });
});
