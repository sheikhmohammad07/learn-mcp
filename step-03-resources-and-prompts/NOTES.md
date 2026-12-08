# MCP prompts and Skills over MCP

The `summarize_notes` prompt is a user-started template. The user chooses it from the client's prompt menu or slash command and can provide its optional `tag` argument. The server returns a message that asks the model to use note resources already attached to the conversation, and to use `list_notes` and `get_note` when it needs more notes. A prompt helps with a task the user chooses to start.

MCP prompts are still part of the specification. They are rarely used because each one depends on the client making its prompt menu easy to find, and someone must choose the prompt before its instructions enter the conversation. This works for a repeatable, user-started action, but it is less convenient for reusable procedures that should guide the model whenever a matching task comes up.

A skill served over MCP, as in Step 10, packages instructions (and optionally related files) with the server's tools. The model chooses a skill based on its description when the current task matches it. The client can show a skill's summary first and load the full content only when needed, keeping unrelated instructions out of the conversation. Because the skill lives beside the tools it explains, the server can update both together and connected clients can use the same playbook without asking users to install a separate copy.

Skill content steers the model, so a client may ask the user to approve a skill before loading it and again when its content changes. Skills over MCP is an extension, and client support varies; Step 10 notes that ChatGPT support is partial. Tools and resources should remain useful when a client does not support the extension.
