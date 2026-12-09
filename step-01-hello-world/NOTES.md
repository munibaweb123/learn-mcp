https://learn-mcp-step-01.shonni-munni.workers.dev/mcp

# Step 01: Hello World — my notes

A minimal remote MCP server: two read-only tools, Streamable HTTP at `/mcp`, running on Cloudflare Workers.

## Deployment

| Item | Value |
| --- | --- |
| Worker name | `learn-mcp-step-01` |
| Deployed Worker URL | https://learn-mcp-step-01.shonni-munni.workers.dev |
| MCP endpoint | https://learn-mcp-step-01.shonni-munni.workers.dev/mcp |
| Platform | Cloudflare Workers |
| Runtime / deployment tool | Wrangler 4.172.0 |

Deployed with `npm run deploy` from `step-01-hello-world/`. The server is stateless: the `createMcpHandler` handler is created once at module level, and its factory builds a fresh `McpServer` for every request, so no request data is kept in memory between calls.

## Implemented tools

1. **`greet`**
   - Accepts a required `name` (string, 1–80 characters).
   - Returns a personalized greeting, in both a text summary and structured content (`name`, `greeting`).
2. **`get_time`**
   - Accepts an optional IANA `timezone` (string, 1–64 characters); omitting it returns UTC.
   - Returns timezone-aware time information (`timezone`, `iso`, `formatted`).

Both tools are annotated read-only, non-destructive, idempotent and not open-world.

## Verification

- Deployment succeeded and returned a live workers.dev URL.
- The public MCP endpoint responded successfully to a request.
- `tools/list` returned both `greet` and `get_time`.
- The server was added as a custom connector in Claude and connected successfully: the connector is named `Learn MCP Step 01` and detected both tools, `greet` and `get_time`.
- Claude Free allows one custom connector, and my previous custom connector already used it, so I removed it and then added `Learn MCP Step 01` in its place; nothing else about the connector setup changed.
- `greet` was called successfully with `Ayesha`.
- `get_time` was called successfully with `Asia/Karachi`.
- Both tool tests were successful.
- A Vitest concurrency test was implemented and passed (`test/stateless.test.ts`): 20 concurrent `greet` requests, each reply containing only its own name, plus a `tools/list` sanity test.
- The TypeScript typecheck passed (`npm run typecheck`).

## How to run, test and deploy

Run these from `step-01-hello-world/`:

```bash
npm install
npm run dev        # local Worker, MCP at http://localhost:8787/mcp by default
npm run typecheck  # wrangler types && tsc
npm test           # Vitest, in the Workers runtime
npm run deploy     # wrangler deploy
```

## Screenshots

The README requires screenshots committed **in this step's folder** as `claude.png` and `chatgpt.png`, showing the model calling `greet` in Claude and in ChatGPT.

### claude.png

![Claude calling greet with Ayesha, then get_time for Asia/Karachi](claude.png)

The model called `greet` with `Ayesha` ("Hello, Ayesha! Welcome to Stockroom's MCP server.") and then `get_time` with `Asia/Karachi`. Saved in this folder as `claude.png`.

### chatgpt.png

Still missing: ChatGPT has not been tested yet, so the README's ChatGPT item and screenshot are both outstanding.

## Submission checklist status

Mirrors the README's checklist, as of this note.

- [ ] Your fork is synced with the bootcamp repo — check this in GitHub Desktop
- [ ] All code for this step is in `step-01-hello-world/` and pushed to your fork — the code is in place locally, but pushing is not done yet
- [x] No secrets are committed — none present in this step
- [x] The server is deployed and the `/mcp` URL works
- [x] It works in claude.ai or Claude Desktop
- [ ] It works in ChatGPT (custom MCP server)
- [ ] Screenshots committed as `claude.png` and `chatgpt.png` in this folder — `claude.png` is in place, `chatgpt.png` still to do
- [x] NOTES.md starts with the live `/mcp` URL
- [x] **[Reflection](#reflection)** — three lines at the end of this file
- [ ] Tagged `step-01-done` and pushed
- [ ] Submitted through the form (fork URL, last step completed, live server URL)

Still to do by hand: test in ChatGPT and save `chatgpt.png`, commit and push in GitHub Desktop (including `claude.png`), tag `step-01-done`, then submit or update the form.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C
Score: 9/10 (90%)
Review: Question 9 — Evaluation Design; concurrent requests test stateless behavior.

## Reflection

_Learned, hard, and next — drafted here; rewrite in your own words before tagging._

**Learned:** a remote MCP server is just a web service that speaks MCP over HTTPS, so one deployed `/mcp` URL can be added as a connector and used by Claude from any device, with nothing installed on my computer.

**Hard:** my first deploy failed because the account had no workers.dev subdomain. I did not guess or change settings blindly; I opened the Cloudflare dashboard, set up the account's workers.dev subdomain there, and the next `npm run deploy` succeeded.

**Next on my own:** I want to understand tool descriptions better, because the model chooses between `greet` and `get_time` from the name, description and input schema alone. I will read "How does the model pick the right tool?" in the book and then reword one description to see the choice change.
