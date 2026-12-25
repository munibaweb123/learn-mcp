// Deliberately interactive. Never send codes through MCP, arguments or logs.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { APPROVED_STEP07_AUTH_DB_ID, buildCfSubprocessInvocation } from "./lib/operator-seed.ts";
import { prepareChallenge } from "./lib/mailbox-challenge.ts";

async function issue() {
  if (!process.stdin.isTTY || !process.stdout.isTTY ||
      process.env.AUTH_DB_ID !== APPROVED_STEP07_AUTH_DB_ID ||
      process.argv.length !== 3 || process.argv[2] !== "--issue-step07") {
    throw new Error();
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const id = await terminal.question("Pending invitation UUID only > ");
    const { sql, code } = await prepareChallenge(id.trim());
    if (await terminal.question("Type ISSUE to store one Step 07 challenge > ") !== "ISSUE") return;
    const cmd = buildCfSubprocessInvocation("cf", ["d1", "query", APPROVED_STEP07_AUTH_DB_ID, "--sql", sql]);
    const { stdout } = await promisify(execFile)(cmd.command, cmd.args, cmd.options);
    const [result] = z.tuple([z.object({
      success: z.literal(true), results: z.tuple([z.object({ email: z.email() })]),
    })]).parse(JSON.parse(String(stdout)));
    process.stdout.write("Deliver only to " + result.results[0].email + "\nOne-time code " + code + "\n");
  } finally {
    terminal.close();
  }
}

issue().catch(() => {
  console.error("Challenge unavailable. Check local terminal, Step 07 target, invitation and challenge expiry. Do not forward any diagnostics.");
  process.exitCode = 1;
});
