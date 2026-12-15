# Drive.Ski Claude Plugin

Live Colorado ski-corridor traffic, departure timing, arrive-by planning, multi-resort drive comparisons, and radar accuracy receipts across 9 Front Range resorts.

## Included Components

* **Remote MCP Server (`.mcp.json`):** Connects directly over HTTPS to `https://drive.ski/mcp` (read-only, zero authentication required) with 5 tools:
  * `get_ski_departure`: Hourly drive-time curve, optimal departure window, and `arrive_by` timing from any Colorado origin.
  * `compare_resorts`: Side-by-side travel times across all 9 Front Range resorts with optional Ikon or Epic pass filtering.
  * `get_corridor_status`: Live speeds, closures, alternating traffic, chain/traction laws, and mountain pass conditions across I-70, US-6, US-40, US-285, US-24, CO-119, and CO-72.
  * `list_resorts`: Supported resorts, pass affiliations, and highway corridors.
  * `get_accuracy_receipts`: Measured travel-time forecast accuracy receipts.
* **Skill (`skills/colorado-ski-traffic/SKILL.md`):** Domain guidance for corridor reporting, honest mountain pass detours, and uncertainty ranges.
* **Command (`commands/ski-drive.md`):** Quick `/drive-ski:ski-drive` workflow for instant departure and comparison checks.

## Documentation & Setup

For full API documentation, web guides, and client setup instructions, see [drive.ski/mcp-server](https://drive.ski/mcp-server/).
