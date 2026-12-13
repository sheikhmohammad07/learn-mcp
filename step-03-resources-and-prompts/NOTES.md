# MCP prompts and Skills over MCP

The `summarize_notes` prompt is a user-started template. The user chooses it from the client's prompt menu or slash command and can provide its optional `tag` argument. The server returns a message that asks the model to use note resources already attached to the conversation, and to use `list_notes` and `get_note` when it needs more notes. A prompt helps with a task the user chooses to start.

MCP prompts are still part of the specification. They are rarely used because each one depends on the client making its prompt menu easy to find, and someone must choose the prompt before its instructions enter the conversation. This works for a repeatable, user-started action, but it is less convenient for reusable procedures that should guide the model whenever a matching task comes up.

A skill served over MCP, as in Step 10, packages instructions (and optionally related files) with the server's tools. The model chooses a skill based on its description when the current task matches it. The client can show a skill's summary first and load the full content only when needed, keeping unrelated instructions out of the conversation. Because the skill lives beside the tools it explains, the server can update both together and connected clients can use the same playbook without asking users to install a separate copy.

Skill content steers the model, so a client may ask the user to approve a skill before loading it and again when its content changes. Skills over MCP is an extension, and client support varies; Step 10 notes that ChatGPT support is partial. Tools and resources should remain useful when a client does not support the extension.

## Feature choices in this server

| Feature | MCP primitive | Why it fits |
| --- | --- | --- |
| `list_notes` | Tool | The model chooses when it needs to find notes. Its optional tag and cursor are parameters the model can supply, and the result is a short, paginated summary. |
| `get_note` | Tool | The model chooses a note ID when it needs the full note. The read-only `note://{id}` resource is also available when a person or host wants to attach that note directly. |
| `create_note` | Tool | Saving data changes state, so it belongs behind an explicitly called tool with a validated input schema. The optional tag is note data, not a separate primitive. |
| `delete_note` | Tool | Deleting data changes state and must be an explicit action. Its destructive annotation lets the host recognize the side effect. |
| Each note at `note://{id}` | Resource | A note is read-only data at a stable URI. The host can list it and let a person choose which note to attach; `resources/read` returns its text. |
| `summarize_notes` | Prompt | It is a reusable message template that a person deliberately starts, optionally with a tag. Its message guides the model to use attached resources and the note tools; the prompt itself does not fetch or change notes. |
| Optional note tag | Tool and prompt arguments, plus resource description/content | A tag is ordinary note metadata. The tools use it to create and filter notes, the prompt uses it to scope a summary, and resource metadata/text helps a person or model recognize a note. It does not need its own primitive. |
| Resource-list change notification | Supporting protocol notification | It tells an already listening client to refresh the resource list after create/delete. It signals a change; it is not another way to read or modify a note. |

Nothing should move in this step. The four tools cover model-chosen lookup and explicit writes; resources offer the host- or user-chosen read path; and the prompt is useful when the user wants to start a summary. If the summary procedure should load whenever the model recognizes a matching task, package it as a skill in Step 10 instead of expanding the prompt. Keep the tools useful on clients that do not support Skills over MCP.
