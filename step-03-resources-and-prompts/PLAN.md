# Add notes resources and `summarize_notes`

## Primitive controls

- **Tools:** model controlled. The model chooses when to call them; here, tools continue to create, list, read, and delete notes.
- **Resources:** host application controlled. The server publishes read-only data at URIs; the host decides how to show or attach it. A host may let a person choose resources or use its own heuristics, including model selection. ([MCP Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources))
- **Prompts:** user controlled. The server writes a reusable message template; the host offers it and the user chooses when to run it, often with arguments. ([MCP Prompts](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts))

## Implementation changes

- Keep the existing note tools and expose each note at `note://{id}`. List current notes through `resources/list` and publish the URI pattern through `resources/templates/list`. Reading a URI returns the note text; invalid or missing notes return a resource error.
- When `create_note` or `delete_note` changes the available resources, call the handler’s resource-list change notification. Keep the handler at module scope so it can reach its own open `subscriptions/listen` streams. Notifications are isolate-local, which is acceptable for this step’s local demonstration; they are not a cross-isolate delivery guarantee.
- Add one optional string `tag` to notes and note creation. Existing notes without tags remain untagged. Include the tag in note summaries and allow `list_notes` to filter by it.
- Add `summarize_notes` with an optional tag argument. Its returned message tells the model to use already attached note resources and, when it needs more notes, call `list_notes` with the tag and `get_note` for full contents. The prompt prepares conversation messages; it does not call tools itself.
- Follow the repository’s MCP SDK v2 requirement (`@modelcontextprotocol/server`); adapt the vendored skill’s concepts rather than copying its SDK v1 import examples.

## Test plan

- Check resource and template listing, reading a note, missing-note errors, and list-change notifications for create/delete on the same open listener.
- Check `prompts/list` and `prompts/get` both with and without a tag, plus tag-filtered note summaries and retrieval.
- Retest existing note-tool behavior. Then try attaching a resource and running the prompt in Claude and ChatGPT; use MCP Inspector where a client does not surface them.

## Assumptions

- A tag is one optional string per note, and old notes have no tag.
- This plan does not include deploying the Worker.
