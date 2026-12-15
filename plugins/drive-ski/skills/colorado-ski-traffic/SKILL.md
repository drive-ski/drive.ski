---
name: "colorado-ski-traffic"
description: "Live Colorado mountain corridor traffic, departure timing, arrive-by planning, multi-resort drive comparisons, and accuracy receipts for I-70, US-6, US-40, US-285, and CO-119 ski resorts using the Drive.Ski MCP server. Activate whenever the user asks when to leave for Colorado skiing, compares drive times across Front Range resorts, checks I-70 or mountain pass closures, or asks about ski traffic forecasts and accuracy."
---

# Colorado Ski Traffic & Departure Timing (Drive.Ski)

Use the bundled `drive-ski` remote MCP server (`https://drive.ski/mcp`, read-only, zero auth) for live Colorado ski-corridor conditions and departure timing across 9 Front Range resorts: Arapahoe Basin (`abasin`), Beaver Creek (`bc`), Breckenridge (`breck`), Copper Mountain (`copper`), Eldora (`eldora`), Keystone (`keystone`), Loveland (`loveland`), Vail (`vail`), and Winter Park (`wp`).

## Tool Selection

1. **Single resort departure or return timing:** Call `get_ski_departure` with `resort`, `origin` (city name, ZIP code, or Colorado hub such as `Denver`, `Boulder`, `Golden`, `Colorado Springs`, `Fort Collins`), `date` (`today`, `tomorrow`, or `YYYY-MM-DD`), and `direction` (`wb` westbound to mountains, `eb` eastbound return).
   * When the user states a target arrival time (for example, "arrive by 8:30 AM for first chair"), pass `arrive_by` (24-hour Mountain Time such as `"08:30"`) and report both the typical departure time and the conservative upper-range departure time when conditions are uncertain.
2. **Comparing multiple resorts or picking the fastest drive:** Call `compare_resorts` with `origin`, `date`, `direction`, and optional `pass` filter (`ikon` or `epic`) and `arrive_by`.
3. **Highway or pass status check ("How is I-70 / Loveland Pass / Berthoud Pass?"):** Call `get_corridor_status` with `corridor` (`I-70`, `US-6`, `US-40`, `US-285`, `US-24`, `CO-119`, or `CO-72`).
4. **Forecast verification and track record:** Call `get_accuracy_receipts` (`detail="summary"` by default) to cite real measured MAE and accuracy receipts.
5. **Listing supported resorts and pass affiliations:** Call `list_resorts`.

## Mountain Corridor Reporting Standards

* **Lead with closures, active incidents, and alternating traffic:** If a corridor or pass has a closure, chain law, traction law, or 2-lane alternating-traffic control, highlight it first with the direction, milepost, and practical impact. Never hide a pinch-point delay behind a corridor-wide average speed.
* **Honest mountain detours only:**
  * If US-6 Loveland Pass closes between Arapahoe Basin and I-70 Exit 216, Arapahoe Basin requires detouring through Eisenhower Tunnel to Silverthorne Exit 205 and approaching eastbound on US-6 (+25m free-flow plus any live tunnel delay). Keystone's primary route already runs via Exit 205 and stays unaffected west of MP 223.
  * Never invent parallel highway detours inside single-canyon pinch points such as Georgetown Hill or Floyd Hill. Only cite real escape routes (US-285 via Hoosier Pass, US-6 Clear Creek Canyon, US-6 Loveland Pass when open).
* **Preserve uncertainty and duration format:** Format durations of 60 minutes or longer as `XhYm` (for example `1h35m`, not `95m`). Include the tool's asymmetric range (`lo` / `hi`) and provenance caveats whenever coverage is partial or weather risk is elevated.
* **Cite canonical links:** Include the `url` returned by the tool (or the resort guide under `https://drive.ski/resorts/<slug>/`) so the user can inspect the interactive curve directly.
