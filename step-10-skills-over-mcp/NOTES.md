Live /mcp URL: TODO — deploy step 10, then replace this line with its live HTTPS /mcp URL.

## Client support

Checked the [MCP client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 2026-12-16. Skills over MCP is not listed as supported for Claude web or Claude Desktop. ChatGPT is marked partial. The tools remain available without Skills support; manual checks in Claude and ChatGPT are still pending.

## Tenant isolation

Automated step 10 tests cover company-scoped skill lists, `skills/get`, and `resources/read`, private cache metadata, digest changes, and rejection of a member's `update_company_playbook` call. Latest test run: 15 test files and 133 tests passed. Manual cross-company client checks are still pending.

## Project defence

Recording (up to five minutes): TODO — record the defence and add its share link here. Cover the working server, one tool end to end, one tenant-isolation decision, and one change made.

## Practice

Practice answers: TODO — add one line of answers before checking the answer key.

## Reflection

What I learned: [write this in your own words]
What was hard and how I got past it: [write this in your own words]
What I will learn next on my own: [write this in your own words]
