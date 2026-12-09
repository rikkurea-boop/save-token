# Save Token
- Use native tools for small tasks; batch 3+ files/commands or >15KB through `save_token_exec`, returning slices/counts.
- For files >30KB or 200 lines, inspect symbols/slices; use the `save-token` skill for CLI/browser workflows.
- Default to `mode: "readonly"`; preview writes with `dryRun: true`.
- At phase boundaries, use `save_token_handoff`; restore with `save_token_resume` and query `save_token_search` scoped by branch/tags.
