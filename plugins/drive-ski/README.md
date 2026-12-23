# Drive.Ski Plugin

Live Colorado ski-corridor traffic, departure timing, arrive-by planning, multi-resort drive comparisons, and radar accuracy receipts across 9 Front Range resorts.

## Try Asking Claude

* "When should I leave Denver for Breckenridge tomorrow to make first chair?"
* "Compare Epic resorts from Boulder this Saturday morning."
* "How is I-70 traffic, Loveland Pass, and chain law right now?"
* "What time should I leave Vail today to beat eastbound return traffic?"

## Included Components

* **Remote MCP Server:** Connects directly to the public read-only Drive.Ski MCP service (no authentication required) with 5 tools:
  * `get_ski_departure`: Hourly drive-time curve, optimal departure window, and `arrive_by` timing from any Colorado origin.
  * `compare_resorts`: Side-by-side travel times across all 9 Front Range resorts with optional Ikon or Epic pass filtering.
  * `get_corridor_status`: Live speeds, closures, alternating traffic, chain/traction laws, and mountain pass conditions across I-70, US-6, US-40, US-285, US-24, CO-119, and CO-72.
  * `list_resorts`: Supported resorts, pass affiliations, and highway corridors.
  * `get_accuracy_receipts`: Measured travel-time forecast accuracy receipts.
* **Colorado Ski Traffic Skill:** Domain guidance for corridor reporting, honest mountain pass detours, and uncertainty ranges.
* **Quick Ski Drive Command:** Use `/drive-ski:ski-drive` for instant departure and comparison checks.

## Documentation

For full documentation and interactive corridor curves, visit the [Drive.Ski MCP Guide](https://drive.ski/mcp-server/).
