# Step 00: Readiness Check — Notes

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js (`node --version`) | v26.14.0 |
| npm (`npm --version`) | 11.21.3 |
| Git (`git --version`) | 2.56.1.windows.2 |
| Wrangler (`npx wrangler --version`) | 4.171.0 |

_Reported by me from my readiness check. Node.js v26.14.0 is above the README's floor of
Node 24.22.1 or later._

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes | — |
| 2. The terminal | Yes | — |
| 3. Reading TypeScript | Yes | — |
| 4. HTTP, JSON and APIs | Yes | — |
| 5. SQL basics | Yes | — |
| 6. Keeping secrets safe | Yes | — |
| 7. Working with Claude in a Claude project | Partial — 2 criteria passed, 1 demonstrated, 2 partially or not verified (see below) | — |

_Checks 1 to 6 are my results from my readiness exercises. "What I read" is empty because I
passed each one and needed no reading. Those exercises happened outside this session, so
Claude holds no evidence for them and records only my results._

### Check 7: evidence

**Passed (2)**

- **Criterion 3: start the skill and ask the deployment-model question.** The
  `build-mcp-server` skill was available and loaded from `.claude/skills/build-mcp-server`.
  Asked which deployment model fits a server Claude and ChatGPT reach over the internet, it
  answered **remote streamable-HTTP MCP server**, and no files were edited.
- **Criterion 5: GitHub Desktop shows no commit I didn't make.** I inspected History in GitHub
  Desktop myself and confirmed the commits shown were already there when I cloned the fork.
  Claude also confirmed that it ran no commands and made no commits, tags or pushes in this
  session.

**Demonstrated in behaviour (1)**

- **Criterion 2: plan first, then approve each command.** Claude asked my permission before
  acting and ran nothing without approval, and it only read the remotes and `AGENTS.md`.
  Whether the project settings themselves enforce this, rather than Claude following what I
  said, is not something this session can show.

**Partially verified or unverified (2)**

- **Criterion 1: my local folder, my fork, and "never commit" instructions in the project
  (partially verified).** Inspected: the local `learn-mcp` folder is the working directory,
  `.git/config` shows `origin` = `https://github.com/munibaweb123/learn-mcp.git` and
  `upstream` = `https://github.com/panaversity/learn-mcp.git`, and `AGENTS.md` says Claude
  "never commits or pushes" (line 40), is "told never to commit or push" (line 20), and "don't
  commit or push" (line 258), while line 40 also allows reading `git status` and diffs.
  Unverified: the project settings showing the folder and the fork as project sources.
- **Criterion 4: permissions, folders and accounts (unverified).** Claude's answer about what
  it can reach was not checked against my real settings, and host-enforced permissions and
  connected accounts were not tested. A rule in a prompt is not a permission.

## Reflection

- What I learned: I learned how to check my development environment, understand Git and GitHub, work with APIs, SQL, TypeScript, and protect secrets. I also learned how to use an AI coding agent safely.

- What was hard, and how I got past it: Understanding permissions, remote MCP deployment, and GitHub configuration was challenging. I got past it by checking each step carefully and asking for explanations.

- What I will learn next on my own: I will learn how to build a remote MCP server using TypeScript, the MCP SDK, and Cloudflare Workers.
