import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { withPgClient } from "../src/db/client.ts";
import { DatabaseError } from "../src/db/errors.ts";
import { createCustomerCandidateKey } from "./lib/customer-candidate-key.ts";
import {
  MigrationError,
  resolveConnectionString,
  verifyTargetIdentity,
  type MigrationTarget,
} from "./migrate.ts";

const LOADER_LOCK_KEY = 684321;
// Production loading is not an approved requirement. The loader may only use
// the test database or the Step 07 development branch.
const TARGETS = new Set<MigrationTarget>(["test", "development"]);

export type LoaderArgs = {
  target: MigrationTarget;
  orgId: string;
  yes: boolean;
  dryRun: boolean;
};

export type CustomerSourceRow = {
  org_id: string;
  line_id: string;
  customer_name: string;
  customer_email: string;
  customer_city: string;
  row_id: string;
};

export type CustomerSourcePayload = {
  orgId: string;
  sourceLineId: string;
  candidateKey: string;
  candidateKeyVersion: string;
  displayValues: {
    name: string;
    email: string;
    city: string;
  };
  provenance: {
    loader: "customer-source-v1";
    source_table: "staging.sales_lines";
    source_line_id: string;
    flat_sales_row_id: string;
  };
};

export type ExistingIdentitySource = {
  candidateKey: string;
  candidateKeyVersion: string;
  displayValues: unknown;
  provenance: unknown;
};

export type LoaderSummary = {
  scanned: number;
  inserted: number;
  skipped: number;
};

export type LoaderClient = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type LoaderDependencies = {
  resolveConnection?: (target: MigrationTarget) => string;
  openClient?: <T>(
    connectionString: string,
    work: (client: LoaderClient) => Promise<T>,
  ) => Promise<T>;
  log?: (message: string) => void;
};

export class LoaderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoaderError";
  }
}

export const SELECT_CUSTOMER_SOURCES_SQL = `
  SELECT
    s.org_id,
    s.line_id::text AS line_id,
    s.customer_name,
    s.customer_email,
    s.customer_city,
    f.row_id::text AS row_id
  FROM staging.sales_lines s
  JOIN staging.flat_sales f
    ON f.org_id = s.org_id
   AND f.row_id = s.line_id
  WHERE s.org_id = $1
  ORDER BY s.org_id, s.line_id
`;

export const SELECT_EXISTING_SOURCE_SQL = `
  SELECT
    candidate_key,
    candidate_key_version,
    display_values,
    provenance
  FROM identity.identity_sources
  WHERE org_id = $1
    AND entity_type = 'customer'
    AND source_table = 'staging.sales_lines'
    AND source_line_id = $2
`;

export const INSERT_CUSTOMER_SOURCE_SQL = `
  INSERT INTO identity.identity_sources (
    org_id,
    entity_type,
    source_table,
    source_line_id,
    source_product_index,
    candidate_key,
    candidate_key_version,
    display_values,
    provenance
  ) VALUES (
    $1,
    'customer',
    'staging.sales_lines',
    $2,
    NULL,
    $3,
    $4,
    $5::jsonb,
    $6::jsonb
  )
`;

export const ADVISORY_LOCK_SQL = "SELECT pg_advisory_xact_lock($1)";

export function parseLoaderArgs(argv: string[]): LoaderArgs {
  const seen = new Set<string>();
  for (const argument of argv) {
    if (!argument.startsWith("--")) continue;
    const name = argument.split("=")[0];
    if (seen.has(name)) {
      throw new LoaderError(`Duplicate option ${name}.`);
    }
    seen.add(name);
  }

  let values: {
    target?: string;
    "org-id"?: string;
    yes?: boolean;
    "dry-run"?: boolean;
  };
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        target: { type: "string" },
        "org-id": { type: "string" },
        yes: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    values = parsed.values;
  } catch {
    throw new LoaderError(
      "Invalid arguments. Use --target test or development with --org-id.",
    );
  }

  if (!values.target) {
    throw new LoaderError(
      "Missing --target. Use --target test or development.",
    );
  }

  if (!TARGETS.has(values.target as MigrationTarget)) {
    throw new LoaderError("Unknown target. Use test or development.");
  }

  const target = values.target as MigrationTarget;
  const orgId = values["org-id"]?.trim();
  if (!orgId) {
    throw new LoaderError("Missing or empty --org-id.");
  }

  const yes = values.yes ?? false;

  // Non-test targets always need explicit confirmation.
  if (target !== "test" && !yes) {
    throw new LoaderError(`Target ${target} requires --yes.`);
  }

  // Dry run is the default. --yes enables writes, while --dry-run always wins.
  const dryRun = (values["dry-run"] ?? false) || !yes;

  return { target, orgId, yes, dryRun };
}

export function buildCustomerSourcePayload(
  row: CustomerSourceRow,
): CustomerSourcePayload {
  const candidate = createCustomerCandidateKey({
    name: row.customer_name,
    email: row.customer_email,
    city: row.customer_city,
  });

  return {
    orgId: row.org_id,
    sourceLineId: row.line_id,
    candidateKey: candidate.candidateKey,
    candidateKeyVersion: candidate.candidateKeyVersion,
    displayValues: {
      name: row.customer_name,
      email: row.customer_email,
      city: row.customer_city,
    },
    provenance: {
      loader: "customer-source-v1",
      source_table: "staging.sales_lines",
      source_line_id: row.line_id,
      flat_sales_row_id: row.row_id,
    },
  };
}

export function classifyExistingSource(
  existing: ExistingIdentitySource,
  expected: CustomerSourcePayload,
): "identical" | "conflict" {
  const same =
    existing.candidateKey === expected.candidateKey &&
    existing.candidateKeyVersion === expected.candidateKeyVersion &&
    isDeepStrictEqual(existing.displayValues, expected.displayValues) &&
    isDeepStrictEqual(existing.provenance, expected.provenance);

  return same ? "identical" : "conflict";
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof DatabaseError) return error.code;
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

async function loadCustomerSources(
  client: LoaderClient,
  orgId: string,
): Promise<LoaderSummary> {
  await client.query(ADVISORY_LOCK_SQL, [LOADER_LOCK_KEY]);

  const sources = await client.query(SELECT_CUSTOMER_SOURCES_SQL, [orgId]);
  let inserted = 0;
  let skipped = 0;

  for (const raw of sources.rows) {
    const row = raw as unknown as CustomerSourceRow;
    const payload = buildCustomerSourcePayload(row);
    const existingResult = await client.query(SELECT_EXISTING_SOURCE_SQL, [
      payload.orgId,
      payload.sourceLineId,
    ]);

    if (existingResult.rows.length > 1) {
      throw new LoaderError(
        "More than one stored source matches this customer source. Resolve the duplicate before loading.",
      );
    }

    const existingRow = existingResult.rows[0];

    if (existingRow) {
      const existing: ExistingIdentitySource = {
        candidateKey: String(existingRow.candidate_key),
        candidateKeyVersion: String(existingRow.candidate_key_version),
        displayValues: existingRow.display_values,
        provenance: existingRow.provenance,
      };

      if (classifyExistingSource(existing, payload) === "conflict") {
        throw new LoaderError(
          "An existing customer source has different stored values. Review it before loading.",
        );
      }

      skipped += 1;
      continue;
    }

    await client.query(INSERT_CUSTOMER_SOURCE_SQL, [
      payload.orgId,
      payload.sourceLineId,
      payload.candidateKey,
      payload.candidateKeyVersion,
      JSON.stringify(payload.displayValues),
      JSON.stringify(payload.provenance),
    ]);
    inserted += 1;
  }

  if (inserted + skipped !== sources.rows.length) {
    throw new LoaderError("The customer source load did not account for every row.");
  }

  return { scanned: sources.rows.length, inserted, skipped };
}

export async function runLoader(
  args: LoaderArgs,
  dependencies: LoaderDependencies = {},
): Promise<LoaderSummary> {
  // Enforce the same restriction on direct callers, not only the CLI parser:
  // this must happen before a connection string is resolved or a client opens.
  if (!TARGETS.has(args.target)) {
    throw new LoaderError("Unsupported target. Use test or development.");
  }

  const log = dependencies.log ?? console.log;
  log(`Target: ${args.target}`);
  log(`Organization: ${args.orgId}`);

  if (args.dryRun) {
    log("Dry run: no database connection or SQL will be executed.");
    return { scanned: 0, inserted: 0, skipped: 0 };
  }

  const resolveConnection =
    dependencies.resolveConnection ??
    ((target: MigrationTarget) => resolveConnectionString(target));
  const openClient =
    dependencies.openClient ??
    (<T>(connectionString: string, work: (client: LoaderClient) => Promise<T>) =>
      withPgClient(connectionString, work));

  const connectionString = resolveConnection(args.target);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await openClient(connectionString, async (client) => {
        await client.query("BEGIN");
        try {
          // The target name alone is not proof: verify the live database and
          // Neon branch before the advisory lock, any read or any write.
          await verifyTargetIdentity(client, args.target);
          const summary = await loadCustomerSources(client, args.orgId);
          await client.query("COMMIT");
          return summary;
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
      });
    } catch (error) {
      if (attempt === 0 && errorCode(error) === "23505") {
        log("A concurrent load inserted a source; re-reading in a new transaction.");
        continue;
      }
      throw error;
    }
  }

  throw new LoaderError("The customer source load did not complete.");
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  try {
    await runLoader(parseLoaderArgs(argv));
  } catch (error) {
    if (
      error instanceof LoaderError ||
      error instanceof DatabaseError ||
      error instanceof MigrationError
    ) {
      // Every one of these messages is fixed and contains no URL, credential
      // or branch value.
      console.error(error.message);
    } else {
      console.error("Customer source loading failed.");
    }
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  await main();
}
