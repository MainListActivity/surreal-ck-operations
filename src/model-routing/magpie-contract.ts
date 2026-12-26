/**
 * The VPS magpie contract, shared by the employee launcher (employee-env.ts, Node) and the owner Worker's cost code
 * (task-cost.ts). Pure on purpose: no node:fs or node:path here, so the Worker dependency graph can reach it.
 */
import { digest, employeeTier, type Tier } from "./policy.ts";

/** magpie on the VPS: the only model endpoint a company employee session talks to. */
export const MAGPIE_BASE = "https://data.maplayer.top/ofm";
/** What magpie declares for every sck group: Claude Code otherwise assumes a 200k window for a custom model id. */
export const GROUP_CONTEXT_TOKENS = 1048576;

/**
 * Routes `coordination_create.model` may pin. Must already be on the employee Magpie key (`sck-employees`);
 * company code never expands Magpie groups or caller-key allowlists. Canonical low-cost Flash route authorized
 * 2026-12-26: observed live POST served deepseek-v4.1-flash with no Grok in a 200-request sample. This is not a
 * Magpie single-upstream formal guarantee — Magpie may still rotate among Flash peers inside the route.
 */
export const COORDINATION_PINNED_MODELS = ["auto/deepseek-v4.1-flash"] as const;
export type CoordinationPinnedModel = (typeof COORDINATION_PINNED_MODELS)[number];
/** Spawn/env marker: when set to an allowlisted route, employee aliases pin to it (no silent group/sck-* downgrade). */
export const SCK_PINNED_MODEL_ENV = "SCK_PINNED_MODEL";

export const isCoordinationPinnedModel = (model: string | undefined): model is CoordinationPinnedModel =>
  typeof model === "string" && (COORDINATION_PINNED_MODELS as readonly string[]).includes(model);

/** The model an employee session runs on. fable is owner-only and clamps to the employee's own tier. */
export function groupModel(tier: Tier, role?: string): string {
  return `group/sck-${tier === "fable" ? employeeTier(role) : tier}`;
}

export const isGroupModel = (model: string | undefined): boolean => /^group\/sck-(opus|sonnet|haiku)$/.test(model ?? "");

/**
 * Task-scoped Magpie route from a persisted `task.model`. Empty/absent → undefined (legacy group tier path).
 * A non-empty value outside the allowlist → undefined so resolveModel refuses the seat (fail closed; never fall
 * back to group/sck-* for a poisoned pin).
 */
export function taskPinnedModel(task?: { model?: string | null } | null): CoordinationPinnedModel | undefined {
  const model = task?.model;
  if (model === undefined || model === null || model === "") return undefined;
  return isCoordinationPinnedModel(model) ? model : undefined;
}

/** One magpie session per (task, employee). Usage rows are matched by this exact key. */
export const sessionKey = (task: string, employee: string): string => `sck-${digest(`${task}:${employee}`)}`;
