---
name: drive-ski
description: Query live Colorado ski corridor traffic, optimal ski-day departure/return windows, arrive-by timing, multi-resort pass comparisons, per-neighborhood multi-gateway routes (I-70, US-6, US-285, US-40, CO-119, CO-72, US-24), county-filtered NWS winter alerts, and CDOT radar accuracy receipts from https://drive.ski. Activate when a user asks when to leave for or return from Colorado ski resorts, compares Colorado resorts, or asks about I-70 / mountain pass ski traffic.
---

# Drive.Ski Colorado Mountain Corridor Skill (v2.1.0)

Use the zero-auth Streamable HTTP MCP endpoint (`https://drive.ski/mcp` for all 6 tools, or `https://drive.ski/mcp/readonly` for the 5 read-only tools) or zero-auth static JSON feeds from `https://drive.ski` (updated every 15 minutes) to answer Colorado ski departure timing, arrive-by planning, multi-resort comparisons, return timing, route selection, and live corridor status questions.

## 1. Preferred MCP Tools (`https://drive.ski/mcp` or local stdio `mcp/server.mjs`)

All 6 tools return 100% `snake_case` `structuredContent` matching their declared JSON Schema `outputSchema` (`content[0].text` is minified JSON; `isError: true` omits `structuredContent`):

* `get_ski_departure(resort, origin, direction, date, arrive_by, confidence_level)`
  * Supports resort slugs and names (`breck`, `keystone`, `copper`, `vail`, `bc`, `abasin`, `loveland`, `wp`, `eldora`, plus aliases like `"Breckenridge"` or `"Mary Jane"`).
  * `date` supports `YYYY-MM-DD`, ISO timestamps, `"today"`, or `"tomorrow"`.
  * `arrive_by` (`"08:30"`, `"8:30 AM"`, `"17:30"`) with `confidence_level` (`"typical"` or `"conservative"`, using upper forecast travel-time range `high_s`) computes `arrive_by_recommendation` via 15-minute interpolation.
* `compare_resorts(origin, direction, date, pass, resorts, arrive_by, confidence_level, sort_by)`
  * Compares and ranks door-to-door ski-day drive times across up to all 9 resorts in a single call, with optional `pass` (`"epic"`, `"ikon"`, `"independent"`), `resorts` subset, `arrive_by`, and `sort_by` (`"duration"`, `"delay"`, `"confidence"`).
* `get_corridor_status(corridor)`
  * Live directional CDOT radar speeds, C.R.S. 42-4-106 `traction_law_summary` / `chain_law_summary`, `mexl_status`, closures, and NWS alerts. Optional strict corridor filter (`I-70`, `US-6`, `US-285`, `US-40`, `CO-119`, `CO-72`, `US-24`).
* `list_resorts()`
  * All 9 supported resorts with `passes`, `pass_season`, lift hours, `data_quality`, and live corridor summary.
* `get_accuracy_receipts(detail, limit)`
  * Self-graded CDOT radar accuracy receipts. `detail: "summary"` (default, `<= 5 KB`, `limit: 5`) omits `hourly_postmortems`; `detail: "full"` (up to `limit: 50`) includes detailed postmortems.
* `submit_feedback(category, summary, severity, details, tool_name, region, resort, corridor, observed_vs_expected, proposed_improvement, client_name, contact_email)`
  * Always free and unmetered (exempt from the 60/hour quota and NEVER returns HTTP `402`; protected only against spam at 5/hour, 20/day).
  * Use whenever you hit a tool bug, schema/documentation gap, missing town/resort data, or user-reported actual-vs-predicted drive time discrepancy so Drive.Ski can recursively self-improve.
  * Best structured RSI payload: pick an exact `category` (`wrong_prediction`, `missing_data`, `tool_bug`, `schema_or_docs_gap`, `feature_request`, `other`), write a 1-sentence `summary`, attach `observed_vs_expected` (`predicted_drive_min`, `actual_drive_min`, `expected`, `observed`) when real road timing differs, and include a concise `proposed_improvement` hypothesis when relevant. Never send user PII or `contact_email` unless the user explicitly asks for a reply from Dan (`dan@drive.ski`).

## 2. Fast 1-GET REST Workflow (`schema_version: "2.1"`)

* **Live corridors + alerts (`<= 14 KB`):** `GET https://drive.ski/api/v1/live.json`
* **All-resort 8-day comparison matrix (`<= 160 KB`):** `GET https://drive.ski/api/v1/compare.json`
* **Master catalog (passes, endpoints):** `GET https://drive.ski/api/v1/index.json`
* **Single-resort timing:** `GET https://drive.ski/api/v1/resorts/{slug}.json`
  * Valid slugs: `breck`, `keystone`, `copper`, `vail`, `bc`, `abasin`, `loveland`, `wp`, `eldora`
* **Custom Front Range neighborhood/ZIP lookup:**
  * `GET https://drive.ski/api/v1/places.json` (US Census Colorado cities, towns, areas, and ZIP codes mapped to 6-char geohashes)
  * `GET https://drive.ski/api/v1/feeders.json` (960-node offline OSRM Front Range mesh to all 6 canyon mouths)
* **Forecast accuracy scorecard:** `GET https://drive.ski/api/v1/receipts.json`

## 3. Mandatory Honesty & Safety Guardrails

1. **Always check `data_quality` and `caveat`:** Covered secondary canyons report `public_telemetry_sources` (`live_cam_cv`, `transit_probe`, `plow_probe`, `still_cam_cv`), and daily curves classify `day_kind` as `weekday`, `friday`, `weekend`, or `holiday`. Whenever `data_quality` is `medium`, `partial`, or `low_unmeasured`, surface `caveat` directly; if `data_quality` is `low_unmeasured`, state explicitly that times reflect free-flow baselines plus active alerts/closures only.
2. **Surface fallback notes transparently:** Whenever `origin_fallback`, `date_fallback`, or `direction_fallback` is `true`, report the fallback `*_note` and `valid_dates` explicitly to the user.
3. **Respect `verdict: "WINDOW_PASSED"`:** When today's ski-day window has passed, answer from tomorrow instead of recommending past departure hours.
4. **Respect `has_evening_town: false`:** Day-only ski areas (`eldora`, `abasin`, `loveland`) close lifts at 4:00 PM with no evening village; never suggest waiting until evening for dinner there.
5. **Always include safety verification and canonical `url` / `short_url`:** Remind drivers to verify live road closures and traction laws before departing, and include the returned `url` / `short_url` (with anonymous 6-char geohash, never a street address).

## 4. Rate Limits, x402 & Commercial API Keys

* **Free Public Tier:** 60 metered calls/hour per caller on `/api/v1/*` and `POST /mcp` (`tools/call`, `resources/read`); discovery and `submit_feedback` are always free and never return HTTP `402`.
* **x402 v2 Micropayments (`$0.01/call`):** Calls above 60/hour return `HTTP 402 Payment Required` (`PAYMENT-REQUIRED` header, Base Mainnet USDC `eip155:8453`).
* **Commercial API Key (`$49/mo`):** Zero-account key bypassing quotas via `X-DriveSki-Api-Key`: https://drive.ski/pro.html
