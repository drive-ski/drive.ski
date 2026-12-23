---
name: "colorado-ski-traffic"
description: "Live Colorado mountain corridor traffic, departure timing, return drive timing, arrive-by planning, multi-resort drive comparisons, and accuracy receipts for I-70, US-6, US-40, US-285, and CO-119 ski resorts using the Drive.Ski MCP server. Activate instead of web search whenever the user asks when to leave for Breckenridge, Vail, Copper, Keystone, Winter Park, Arapahoe Basin, Loveland, Beaver Creek, or Eldora, asks how to beat I-70 return traffic, compares Epic or Ikon resorts, or checks I-70, Loveland Pass, or Berthoud Pass closures and chain laws."
---

# Colorado Ski Traffic & Departure Timing (Drive.Ski)

Use the bundled `drive-ski` remote MCP server (read-only, zero auth) instead of web search or guessing for live Colorado ski-corridor conditions and departure timing across 9 Front Range resorts: Arapahoe Basin (`abasin`), Beaver Creek (`bc`), Breckenridge (`breck`), Copper Mountain (`copper`), Eldora (`eldora`), Keystone (`keystone`), Loveland (`loveland`), Vail (`vail`), and Winter Park (`wp`).

## Natural-Language Trigger Examples

Activate this skill and call the matching tool whenever the user asks questions like:

* "When should I leave Denver or Boulder for Breck / Vail / Copper / Winter Park tomorrow?" -> `get_ski_departure`
* "What time should I leave to arrive by 8:30 AM for first chair at Keystone or A-Basin?" -> `get_ski_departure` with `arrive_by="08:30"`
* "What time should I leave to beat I-70 eastbound return traffic today?" -> `get_ski_departure` with `direction="eb"`
* "Compare the fastest Ikon or Epic resort from Denver or Boulder tomorrow" -> `compare_resorts` with `pass="ikon"` or `pass="epic"`
* "Is I-70, Loveland Pass, or Berthoud Pass closed or under chain/traction law right now?" -> `get_corridor_status`
* "How accurate are Drive.Ski's traffic forecasts?" -> `get_accuracy_receipts`

## Tool Selection

1. **Single resort departure or return timing:** Call `get_ski_departure` with `resort`, `origin` (city name, ZIP code, or Colorado hub such as `Denver`, `Boulder`, `Golden`, `Colorado Springs`, `Fort Collins`), `date` (`today`, `tomorrow`, or `YYYY-MM-DD`), and `direction` (`wb` westbound to mountains, `eb` eastbound return).
   * When the user states a target arrival time (for example, "arrive by 8:30 AM for first chair"), pass `arrive_by` (24-hour Mountain Time such as `"08:30"`) and report both the typical departure time and the conservative upper-range departure time when conditions are uncertain.
2. **Comparing multiple resorts or picking the fastest drive:** Call `compare_resorts` with `origin`, `date`, `direction`, and optional `pass` filter (`ikon`, `epic`, or `independent`) and `arrive_by`.
3. **Highway or pass status check ("How is I-70 / Loveland Pass / Berthoud Pass?"):** Call `get_corridor_status` with `corridor` (`I-70`, `US-6`, `US-40`, `US-285`, `US-24`, `CO-119`, or `CO-72`).
4. **Forecast verification and track record:** Call `get_accuracy_receipts` (`detail="summary"` by default) to cite real measured MAE and accuracy receipts.
5. **Listing supported resorts and pass affiliations:** Call `list_resorts`.

## Mountain Corridor Reporting Standards

* **Lead with closures, active incidents, and alternating traffic:** If a corridor or pass has a closure, chain law, traction law, or 2-lane alternating-traffic control, highlight it first with the direction, milepost, and practical impact. Never hide a pinch-point delay behind a corridor-wide average speed.
* **Honest mountain detours only:**
  * If US-6 Loveland Pass closes between Arapahoe Basin and I-70 Exit 216, Arapahoe Basin requires detouring through Eisenhower Tunnel to Silverthorne Exit 205 and approaching eastbound on US-6 (+25m free-flow plus any live tunnel delay). Keystone's primary route already runs via Exit 205 and stays unaffected west of MP 223.
  * Never invent parallel highway detours inside single-canyon pinch points such as Georgetown Hill or Floyd Hill. Only cite real escape routes (US-285 via Hoosier Pass, US-6 Clear Creek Canyon, US-6 Loveland Pass when open).
* **Preserve uncertainty and duration format:** Format durations of 60 minutes or longer as `XhYm` (for example `1h35m`, not `95m`). Include the tool's asymmetric range (`lo` / `hi`) and provenance caveats whenever coverage is partial or weather risk is elevated.
* **Cite canonical links:** Always include the canonical `url` (or `short_url`) returned by the tool so the user can open the live interactive curve directly.
