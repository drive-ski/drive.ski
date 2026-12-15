---
description: "Check live Colorado ski drive timing, optimal departure windows, or compare resorts via Drive.Ski"
argument-hint: "[resort or compare] [from origin] [today or tomorrow] [arrive-by HH:MM]"
---

Use the `drive-ski` MCP tools to answer the user's Colorado ski-drive request above.

1. If the user asks to compare resorts (or passes `compare`, `ikon`, or `epic`), call `compare_resorts` and rank the fastest clean options with departure windows, typical durations (`XhYm`), and active hazards.
2. If the user names a specific resort (`breck`, `vail`, `copper`, `keystone`, `abasin`, `loveland`, `wp`, `bc`, or `eldora`), call `get_ski_departure` (passing `origin`, `date`, `direction`, and `arrive_by` when provided).
3. If the user asks about a highway (`I-70`, `US-6`, `US-40`, `US-285`, `CO-119`, `CO-72`), call `get_corridor_status`.
4. Lead with any active closures, alternating traffic, chain laws, or traction laws, state the recommended departure window with its low-to-high range, and include the canonical `drive.ski` link returned by the tool.
