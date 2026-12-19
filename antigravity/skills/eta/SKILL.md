---
name: eta
description: >-
  Open the live Turn ETA countdown panel and run turn-eta commands: show
  accuracy stats (`/eta`), learn from past Antigravity transcripts
  (`/eta learn`), toggle zero-token turn-start inline ETA banners
  (`/eta inline on` or `/eta inline off`), or delete learned data (`/eta reset`).
---

# Turn ETA (`/eta`)

Use the `open_eta_panel` MCP tool from server `turn-eta_eta` (via `call_mcp_tool`
if lazy-loaded, or directly if eager) to open the live Turn ETA side panel and
execute the requested action:

| User request | `action` argument |
| --- | --- |
| `/eta` or "show eta" or "eta stats" | `"stats"` |
| `/eta panel` or "open eta panel" | `"status"` |
| `/eta learn` | `"learn"` |
| `/eta inline on` | `"inline_on"` |
| `/eta inline off` | `"inline_off"` |
| `/eta reset` | `"reset"` |

After calling `open_eta_panel`, present the returned plain-text summary
concisely to the user. In the Antigravity App, the interactive Turn ETA side
panel will also open automatically so the user can watch the live countdown,
inspect accuracy charts, and trigger actions directly without spending tokens.
