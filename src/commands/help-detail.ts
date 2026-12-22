import { escapeMd } from "../notifications/format.js";
import type { BotConfig } from "../config.js";
import { helpMessage } from "./help.js";

export interface CommandDetail {
  usage: string;
  arguments: string;
  whoCanRun: string;
  operatorOnly: boolean;
  description: string;
  examples: readonly string[];
}

export const COMMAND_DETAILS: Record<string, CommandDetail> = {
  start: {
    usage: "/start",
    arguments: "None",
    whoCanRun: "Anyone",
    operatorOnly: false,
    description: "Start interacting with the bot and view an overview of what it does and available commands.",
    examples: ["/start"],
  },
  help: {
    usage: "/help [command]",
    arguments: "[command] (optional) — command name to show detailed help for",
    whoCanRun: "Anyone",
    operatorOnly: false,
    description: "Show general help listing all commands, or detailed help with usage, arguments, and examples for a specific command.",
    examples: ["/help", "/help preview", "/help audit", "/help status"],
  },
  about: {
    usage: "/about",
    arguments: "None",
    whoCanRun: "Anyone",
    operatorOnly: false,
    description: "Show the bot version, the Stellar network it watches, and where its source lives.",
    examples: ["/about"],
  },
  menu: {
    usage: "/menu",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Show an interactive navigation menu with buttons for status, contracts, and help.",
    examples: ["/menu"],
  },
  status: {
    usage: "/status",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Display the last-seen ledger number, watched contracts, poller health, and sync status.",
    examples: ["/status"],
  },
  events: {
    usage: "/events [page]",
    arguments: "[page] (optional, default: 1) — positive integer page of retained recent event summaries",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Display a paginated, bounded list of recent canonical contract event summaries retained in memory.",
    examples: ["/events", "/events 1", "/events 2"],
  },
  activity: {
    usage: "/activity",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Summarize retained recent event activity (claim and squad counts, total stake, and total deposit volume).",
    examples: ["/activity"],
  },
  claim: {
    usage: "/claim <claim_id>",
    arguments: "<claim_id> (required) — a non-negative integer claim ID",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Show the timeline of a claim from recent events retained in memory.",
    examples: ["/claim 42"],
  },
  closing: {
    usage: "/closing [horizon]",
    arguments:
      "[horizon] (optional, default: 24h) — a positive whole number of minutes, hours or days such as 90m, 6h or 2d (a bare number means hours), from 1m up to 7d",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description:
      "List open squad markets whose deadline falls within the horizon, soonest first, from recent events retained in memory.",
    examples: ["/closing", "/closing 6h", "/closing 90m", "/closing 3d"],
  },
  fees: {
    usage: "/fees",
    arguments: "None — operator only: summarizes fee events from the retained event window",
    whoCanRun: "Operator only",
    operatorOnly: true,
    description: "Summarize fee events from the retained event window, showing total fees, breakdown by contract and recipient, and the covered ledger range.",
    examples: ["/fees"],
  },
  audit: {
    usage: "/audit",
    arguments: "None",
    whoCanRun: "Operator only",
    operatorOnly: true,
    description: "Operator only: display a bounded, redacted audit report of recent administrative operations and poller state changes.",
    examples: ["/audit"],
  },
  contracts: {
    usage: "/contracts",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Display watched Soroban contract addresses (market and squad) with links to Stellar block explorers.",
    examples: ["/contracts"],
  },
  filters: {
    usage: "/filters",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Display active notification filters, global feature flags, category allowlists, and redacted chat routing settings.",
    examples: ["/filters"],
  },
  health: {
    usage: "/health",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Run operational readiness checks and display health status for RPC connectivity and chain clocks.",
    examples: ["/health"],
  },
  preview: {
    usage: "/preview [market|squad]",
    arguments: "[market|squad] (optional, default: market) — contract event notification format to preview",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Preview Telegram channel notification formatting and verify link preview settings for market or squad contracts.",
    examples: ["/preview", "/preview market", "/preview squad"],
  },
  categories: {
    usage: "/categories",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Display observed claim categories and counts derived from seen events, marking any filtered out by configuration.",
    examples: ["/categories"],
  },
  stats: {
    usage: "/stats",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Display live notification delivery counters, Soroban RPC call and error counts, and process uptime.",
    examples: ["/stats"],
  },
  pause: {
    usage: "/pause",
    arguments: "None",
    whoCanRun: "Operator only",
    operatorOnly: true,
    description: "Operator only: pause polling for new contract events without modifying stored cursors.",
    examples: ["/pause"],
  },
  resume: {
    usage: "/resume",
    arguments: "None",
    whoCanRun: "Operator only",
    operatorOnly: true,
    description: "Operator only: resume polling for contract events immediately if paused.",
    examples: ["/resume"],
  },
  follow: {
    usage: "/follow <ref>",
    arguments: "<ref> (required) — a market or squad reference, e.g. market:abc or squad:xyz",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Subscribe this chat to on-chain notifications for a specific market or squad ref. Each chat has a per-chat follow limit; the installation also has a global cap. Use /unfollow to free up a slot.",
    examples: ["/follow market:abc", "/follow squad:xyz"],
  },
  unfollow: {
    usage: "/unfollow <ref>",
    arguments: "<ref> (required) — the market or squad reference to remove",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "Remove a follow subscription from this chat. The chat will no longer receive notifications for the given ref. Use /follows to see active subscriptions.",
    examples: ["/unfollow market:abc", "/unfollow squad:xyz"],
  },
  follows: {
    usage: "/follows",
    arguments: "None",
    whoCanRun: "Anyone in allowed chats",
    operatorOnly: false,
    description: "List all active follow subscriptions for this chat. Use /follow to add one and /unfollow to remove one.",
    examples: ["/follows"],
  },
};

/**
 * Renders detailed help for a given command.
 * If the command is not recognized, falls back to the normal help message.
 * All dynamic and static content is safely escaped for MarkdownV2 using escapeMd.
 */
export function helpDetailMessage(command: string, config?: BotConfig): string {
  const normalized = (command ?? "").trim().replace(/^\//, "").toLowerCase();
  const detail = COMMAND_DETAILS[normalized];
  if (!detail) {
    return helpMessage(config);
  }

  const lines: string[] = [
    `*Command:* /${escapeMd(normalized)}`,
    "",
    escapeMd(detail.description),
    "",
    `*Usage:* ${escapeMd(detail.usage)}`,
    `*Arguments:* ${escapeMd(detail.arguments)}`,
    `*Who can run it:* ${escapeMd(detail.whoCanRun)}`,
  ];

  if (detail.examples && detail.examples.length > 0) {
    lines.push("", "*Examples:*");
    for (const example of detail.examples) {
      lines.push(escapeMd(`• ${example}`));
    }
  }

  return lines.join("\n");
}
