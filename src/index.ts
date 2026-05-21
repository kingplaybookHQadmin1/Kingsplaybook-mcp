#!/usr/bin/env node
/**
 * kingsplaybook-mcp — MCP server for the KingsPlaybook Developer API.
 *
 * A thin stdio wrapper over the public /v1 REST API. An AI agent
 * building a sports-betting bot or analytics tool gets KingsPlaybook's
 * confirmed lineups, raw player projections, canonical game lines, and
 * pick-history archive as native MCP tools.
 *
 * Authenticate by setting KINGSPLAYBOOK_API_KEY to a kp_live_ key
 * (get one at https://kingsplaybook.org/devs).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { apiGet, ApiError, CHARACTER_LIMIT, getApiKey } from "./api.js";

const LEAGUES = ["nba", "mlb", "nhl"] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const server = new McpServer({
  name: "kingsplaybook-mcp",
  version: "0.1.0",
});

/**
 * Turn an API response object into an MCP tool result. Applies the
 * character limit so a huge slate can't blow the agent's context — when
 * over the limit it returns the `meta` block plus a narrow-the-query
 * hint instead of the full payload.
 */
function toResult(payload: unknown) {
  const json = JSON.stringify(payload, null, 2);
  if (json.length > CHARACTER_LIMIT) {
    const meta =
      payload && typeof payload === "object" && "meta" in payload
        ? (payload as { meta: unknown }).meta
        : undefined;
    const note = {
      error: "response_too_large",
      message:
        `The response was ${json.length} characters, over the ` +
        `${CHARACTER_LIMIT}-character limit. Narrow the query — request a ` +
        "single league + date, or for pick history add a 'type' or " +
        "'sport' filter.",
      meta,
    };
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(note, null, 2) },
      ],
    };
  }
  return { content: [{ type: "text" as const, text: json }] };
}

/** Run a tool body; convert any ApiError into a clean isError result. */
async function run(fn: () => Promise<unknown>) {
  try {
    return toResult(await fn());
  } catch (err) {
    const message =
      err instanceof ApiError
        ? err.message
        : `Unexpected error: ${
            err instanceof Error ? err.message : String(err)
          }`;
    return {
      content: [{ type: "text" as const, text: `Error: ${message}` }],
      isError: true,
    };
  }
}

// Every tool here is a read-only GET against an external API.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const leagueArg = z.enum(LEAGUES).describe("League: nba, mlb, or nhl");
const dateArg = z
  .string()
  .regex(ISO_DATE, "date must be ISO-8601 (YYYY-MM-DD)")
  .describe("Game date, ISO-8601 (YYYY-MM-DD)");

// ── kingsplaybook_get_lineups ─────────────────────────────────────────
server.registerTool(
  "kingsplaybook_get_lineups",
  {
    title: "Get confirmed lineups",
    description:
      "Confirmed / projected starting lineups for every game on a given " +
      "league + date, split into home and away rosters. Available on " +
      "every KingsPlaybook plan, including Free.\n\n" +
      "Args: league ('nba' | 'mlb' | 'nhl'), date ('YYYY-MM-DD').\n" +
      "Returns JSON: { data: [ { event_id, league, game_date, home_team, " +
      "away_team, lineups: { home: [players], away: [players] }, " +
      "updated_at } ], meta: { count, league, date, as_of } }.",
    inputSchema: { league: leagueArg, date: dateArg },
    annotations: READ_ONLY,
  },
  async ({ league, date }) =>
    run(() => apiGet("/v1/lineups", { league, date })),
);

// ── kingsplaybook_get_projections ─────────────────────────────────────
server.registerTool(
  "kingsplaybook_get_projections",
  {
    title: "Get player projections",
    description:
      "Raw player stat projections — KingsPlaybook's model output, the " +
      "projected number only — for every game on a league + date. " +
      "Requires a Starter plan or higher.\n\n" +
      "Args: league ('nba' | 'mlb' | 'nhl'), date ('YYYY-MM-DD').\n" +
      "Returns JSON: { data: [ { player_name, stat_type, line, " +
      "direction, projection, league, event_id, game_date, updated_at } " +
      "], meta: { count, league, date, tier, as_of } }.",
    inputSchema: { league: leagueArg, date: dateArg },
    annotations: READ_ONLY,
  },
  async ({ league, date }) =>
    run(() => apiGet("/v1/projections", { league, date })),
);

// ── kingsplaybook_get_lines ───────────────────────────────────────────
server.registerTool(
  "kingsplaybook_get_lines",
  {
    title: "Get canonical game lines",
    description:
      "KingsPlaybook's canonical game-market lines — moneyline, spread, " +
      "and total — aggregated across tracked sportsbooks, per game on a " +
      "league + date. Requires a Pro plan or higher.\n\n" +
      "Args: league ('nba' | 'mlb' | 'nhl'), date ('YYYY-MM-DD').\n" +
      "Returns JSON: { data: [ { event_id, home_team, away_team, " +
      "markets: [ { market_type, selections: [ { selection, line, " +
      "prices: [ { book, price, decimal } ] } ] } ] } ], meta }.",
    inputSchema: { league: leagueArg, date: dateArg },
    annotations: READ_ONLY,
  },
  async ({ league, date }) =>
    run(() => apiGet("/v1/lines", { league, date })),
);

// ── kingsplaybook_get_pick_history ────────────────────────────────────
server.registerTool(
  "kingsplaybook_get_pick_history",
  {
    title: "Get pick performance history",
    description:
      "KingsPlaybook's publicly-posted picks for a date — game-market " +
      "and player-prop — each with its result and closing-line context. " +
      "Use this to backtest against the actual posted record. Requires " +
      "a Premium plan.\n\n" +
      "Args: date ('YYYY-MM-DD'); optional type ('game' | 'prop', omit " +
      "for both); optional sport (e.g. 'nba').\n" +
      "Returns JSON: { data: { game_picks: [...], prop_picks: [...] }, " +
      "meta: { count, game_pick_count, prop_pick_count, date, ... } }.",
    inputSchema: {
      date: dateArg,
      type: z
        .enum(["game", "prop"])
        .optional()
        .describe(
          "Filter to game-market or player-prop picks; omit for both",
        ),
      sport: z
        .string()
        .optional()
        .describe("Optional sport filter, e.g. nba, mlb, nhl"),
    },
    annotations: READ_ONLY,
  },
  async ({ date, type, sport }) =>
    run(() => apiGet("/v1/history/picks", { date, type, sport })),
);

// ── kingsplaybook_get_freshness ───────────────────────────────────────
server.registerTool(
  "kingsplaybook_get_freshness",
  {
    title: "Get data freshness",
    description:
      "Per-domain data-age signal — when the projection pipeline, " +
      "lineups, and lines were each last updated. Check this to decide " +
      "whether the data is fresh enough before acting on it. Works on " +
      "any plan.\n\n" +
      "Args: none.\n" +
      "Returns JSON: { data: { snapshot: { latest_farmer_harvest_at, " +
      "latest_crown_scored_at }, lineups: { latest_updated_at }, lines: " +
      "{ latest_updated_at } }, meta: { as_of } }.",
    inputSchema: {},
    annotations: READ_ONLY,
  },
  async () => run(() => apiGet("/v1/meta/freshness")),
);

// ── Boot ──────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  // Fail fast with a clear message if the key is missing — better than
  // every tool call returning an auth error later.
  getApiKey();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdio servers must never write to stdout — it corrupts the protocol
  // stream. All logging goes to stderr.
  console.error("kingsplaybook-mcp running (stdio)");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
