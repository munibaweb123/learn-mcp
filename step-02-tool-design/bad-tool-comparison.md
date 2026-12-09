# Bad design vs good design: `save` and `create_note`

This comparison is a teaching artifact. `save` lives in `src/bad-tool.ts` and
is **never registered in the production server**. The good tool is
`create_note` in `src/server.ts`.

The outcomes below are **expected**, based on how MCP hosts read tool names,
descriptions and schemas. They are not measured results. Prompt 7 tests actual
tool selection in Claude and ChatGPT.

## Side by side

| Aspect | `create_note` (good) | `save` (bad) |
| --- | --- | --- |
| **Name** | `create_note`: a verb plus the object the user talks about. Tools are searched by the words users say, so "note" appears in the name. | `save`: generic. It says nothing about *what* is saved, and does not contain "note". |
| **Description** | One paragraph that says what it does (creates a note from a title and text), what it returns (the new ID and creation time), when to use it, and that a retry makes a duplicate. | None. The model has to guess the tool's purpose from a one-word name and a schema field called `content`. |
| **Input schema** | Required `title` (1–120 characters, trimmed, described) and required `text` (1–4000 characters, rejects whitespace-only, described). The model is told exactly what to send and what the limits are. | `z.object({ content: z.string().optional() })`: one optional, unbounded, undescribed string. The model may send nothing, send everything as one blob, or put a title in the body. The server cannot tell whether the call was well formed. |
| **Output** | Structured content (`id`, `title`, `createdAt`) plus a short text summary, checked against an output schema. The user and the model can confirm the note exists and use its ID. | A fixed `"Saved."` acknowledgement with no structured content. Nothing proves a note was created, and there is no ID to read or delete it later. |
| **Annotations** | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`: an honest description of a write tool that creates a new note. | None. Spec defaults are cautious (`readOnlyHint: false`, `destructiveHint: true`, `openWorldHint: true`), so the host must assume the worst and cannot present an accurate confirmation. |

## Expected tool selection

These phrases are worded the way a user would say them. The model sees the tool
list and picks one, or asks for clarification.

| User says | Expected with both tools present | Why |
| --- | --- | --- |
| "Add a note that Ali at Karachi Foods wants a price list" | `create_note` | The name contains "note"; `save` contains nothing the user said. The description confirms this is the tool for writing a note down. |
| "Save this: call Ali on Friday" | `save` may match the verb "save", but a **successful** `create_note` call is the expected overall outcome | The vague tool can win a keyword match, which is exactly the trap. Even if it is called, `content` is optional and the result is only "Saved.", so the model gets no title/body contract and no confirmation. The good tool's description and schema still tell the model how to file the information properly. |
| "Write down this information: the Lahore order ships Monday" | `create_note`, or a clarifying question | Neither name contains "write down". `create_note` at least has a description that explains it records a note; `save` has no description at all, so there is nothing to match beyond a generic verb. |
| "Create a note called 'Stockroom follow-up' saying to call at 4pm" | `create_note` | Name, description and schema all line up with the request; the title and body map directly onto two required fields. |
| "Store the price list for next week" | Likely `create_note`, but this is the weakest case | "Store" is not in either name; the good tool's description is the only semantic signal. `save` stays invisible to a description-based search. |

## Why the good tool is likely to be selected more reliably

1. **The name matches the user's vocabulary.** "Note" is the word a sales rep
   uses. Tool search and the model both get a direct hit; `save` is generic and
   could mean saving anything.
2. **The description removes ambiguity.** It says what the tool does, what it
   returns and when to use a sibling (`get_note`, `delete_note`). `save` has no
   contract, so the model must infer intent from `content`.
3. **The schema turns intent into arguments.** Required `title` and `text`, with
   limits, mean a successful call produces a usable note. The loose schema
   accepts `{}` and still replies "Saved.", which is worse than an error: the
   user believes something was stored when nothing was described.
4. **The output closes the loop.** An ID and creation time let the model confirm
   the write and continue with `get_note` or `delete_note`. A fixed "Saved."
   gives it nothing to verify or act on.
5. **The annotations are honest.** A host can treat `create_note` as a safe
   write, while `save` inherits the cautious defaults and may trigger a
   confirmation for the wrong reason.

The lesson is not that a bad tool is never called. A vague name can win a
keyword match. The lesson is that a correct, verifiable call needs a name,
description, schema and output that all point at the same job.
