# Security Policy

## Scope

Drive.Ski (`https://drive.ski` and `https://drive.ski/mcp`) is a read-only, zero-authentication public web app, JSON feed, and Model Context Protocol (MCP) server for Colorado ski corridor travel timing.

* No user accounts, passwords, cookies, or personal API tokens are accepted or stored.
* All MCP tools (`get_ski_departure`, `compare_resorts`, `get_corridor_status`, `list_resorts`, `get_accuracy_receipts`) and resources (`drive://*`) are strictly read-only (`readOnlyHint: true`, `destructiveHint: false`).
* Origins are coarsened to 6-character geohashes client-side before link sharing; raw street addresses are never required.

## Reporting a Vulnerability

Please report security issues privately using GitHub Security Advisories or email:

* https://github.com/drive-ski/drive.ski/security/advisories/new
* dan@drive.ski

Include reproduction steps, affected endpoint or file path, and expected vs. observed behavior. We aim to acknowledge reports within 48 hours and publish remediation details once verified.

## Supported Versions

Only the latest live deployment (`https://drive.ski` / `main`) is supported.
