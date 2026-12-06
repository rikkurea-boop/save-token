# Save Token
- For 3+ files or large outputs, use save_token_exec; return only relevant slices/counts. Use native tools for small tasks.
- Avoid whole-file reads over 30 KB or 200 lines; inspect symbols or read slices. Follow the save-token skill for CLI/browser workflows.
- Default to readonly; dry-run writes first. Keep trust-boundary checks, error handling and tests.
- Near context limits, hand off. On cache/resume requests, use save_token_resume/search scoped by branch/tags; do not dump transcripts.
- Make the smallest complete change; report unchecked work and risks.
