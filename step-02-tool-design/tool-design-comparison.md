# Why the good notes tools are easier to choose

| Good design | Deliberately poor example |
| --- | --- |
| `create_note`, `get_note`, and `delete_note` name distinct actions; `list_notes` clearly signals a read. | `note` does not tell the model which action it performs. |
| Each description explains the user intent for that tool and points to a better fit when the note ID is unknown. | There is no description, so the model has little guidance for choosing the tool. |
| Required fields and limits are explicit: create needs a bounded title and content; get and delete need a UUID. | Every field is optional, with no format or length limits, so incomplete and ambiguous calls pass the schema. |
| Separate tools make the requested operation visible in the tool list. | One vague tool mixes several actions behind an optional `action` string. |

The specific names, descriptions, and input schemas give the model clearer evidence about which tool matches the user's request and what arguments it needs. That reduces ambiguity and invalid calls; it improves tool selection but cannot guarantee the model will always choose correctly.

The intentionally poor example is isolated in `src/poorly-designed-tool.example.ts` and is not registered by the live server.
