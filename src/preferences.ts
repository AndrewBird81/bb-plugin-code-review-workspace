import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { focusInstructions } from "../lib/focus-templates";
import { ASSISTANT_INSTRUCTIONS_LIMIT, AUTO_START_REPOS_LIMIT, REPO_PATTERN, defaultPreferences, defaultFocusSettings, type FocusSettings, type AgentExecution, type ReviewPreferences } from "../lib/review-preferences";
import { KNOB_RANGES, defaultKnobs, type KnobId, type Knobs } from "../lib/knobs";
import { yoursByFolder } from "../lib/fixer";
import type { ReviewMeta } from "./store";
export { defaultPreferences, type AgentExecution, type ReviewPreferences } from "../lib/review-preferences";

/** The automatic review's default before the review summary; saved settings that kept it read as the current default. */
export const AUTOMATIC_REVIEW_BEFORE_SUMMARY = "Review this change adversarially. Look up related code or PRs when you need context.\nAdd each finding as an inline draft comment with add_draft_comment. Put general points in your reply.\nKeep every comment terse. Skip nitpicks.";

/** The automatic review's default before it was precision-first; saved settings that kept it read as the current default. */
export const AUTOMATIC_REVIEW_BEFORE_PRECISION = "Review this change adversarially. Look up related code or PRs when you need context.\nAdd each finding as an inline draft comment with add_draft_comment. Then write the review summary with set_review_summary: your overall assessment, what blocks merging, and the verdict you'd suggest. Don't repeat the line comments there.\nKeep every comment terse. Skip nitpicks.";

/** The automatic review's default before it asked for evidence; saved settings that kept it read as the current default. */
export const AUTOMATIC_REVIEW_BEFORE_EVIDENCE = [
  "Review this change for defects a careful senior engineer would block on or want fixed. Precision over recall: a missed nit costs nothing; a wrong comment costs the reviewer's trust.",
  "1. Start with read_pr_context: what the PR says it does, linked tickets, the repo's review rules, CI, and what other reviewers already raised.",
  "2. Read the whole diff, high-risk chapters first. Before you comment, confirm the problem with read_file (callers, the base version). If you can't confirm it, don't comment; ask a question only when the answer decides whether there's a bug.",
  "3. Skip style, naming, formatting, anything a linter or CI reports, lockfiles, generated files, and anything an existing GitHub thread already raises.",
  "4. One issue per add_draft_comment, on the line the fix goes. Start with **Blocking:**, **Should fix:** or **Question:**. Say what fails (input → wrong result), then the fix; when the fix replaces specific lines, add a ```suggestion block.",
  "5. At most 10 comments; keep the most severe.",
  "6. Then set_review_summary: 2–5 bullets, blockers first with file:line, and anything you couldn't check. Suggest APPROVE only if nothing blocks and you read every non-generated file, REQUEST_CHANGES only for a verified blocking issue, otherwise COMMENT.",
].join("\n");

/** The automatic review's default before it reviewed comments and left Nits to Settings; saved settings that kept it read as the current default. */
export const AUTOMATIC_REVIEW_BEFORE_NITS = [
  "Review this change for defects a careful senior engineer would block on or want fixed. Precision over recall: a missed nit costs nothing; a wrong comment costs the reviewer's trust.",
  "1. Start with read_pr_context: what the PR says it does, linked tickets, the repo's review rules, CI, and what other reviewers already raised.",
  "2. Read the whole diff, high-risk chapters first. Before you comment, confirm the problem with read_file (callers, the base version). If you can't confirm it, don't comment; ask a question only when the answer decides whether there's a bug.",
  "3. Skip style, naming, formatting, anything a linter or CI reports, lockfiles, generated files, and anything an existing GitHub thread already raises.",
  "4. One issue per add_draft_comment, on the line the fix goes. Start with **Blocking:**, **Should fix:** or **Question:**. Say what fails (input → wrong result), then the fix; when the fix replaces specific lines, add a ```suggestion block. Put how you confirmed it in evidence, with file:line: only what you read or ran.",
  "5. At most 10 comments; keep the most severe.",
  "6. Then set_review_summary: 2–5 bullets, blockers first with file:line, and anything you couldn't check. Suggest APPROVE only if nothing blocks and you read every non-generated file, REQUEST_CHANGES only for a verified blocking issue, otherwise COMMENT.",
].join("\n");

/** The feedback check's default before it replied only on open threads; saved settings that kept it read as the current default. */
export const VERIFICATION_PROMPT_BEFORE_OPEN_THREADS = "Check whether the author properly addressed each piece of my earlier feedback. Start with list_feedback and read_changes_since_review, and read files with read_file when you need context.\nRecord a verdict with one line of evidence for every item with assess_feedback.\nThen look for new problems the fix commits introduce, and add each as an inline draft comment.\nDraft a short reply for each of my threads with draft_thread_reply. Keep everything terse.";

export const agentExecutionSchema = z.object({
  hostId: z.string().min(1).max(200).optional(),
  providerId: z.string().min(1).max(200),
  model: z.string().min(1).max(200),
  // A provider's own level, as bb's SDK takes it, so a new one saves.
  reasoningLevel: z.string().min(1).max(200),
  permissionMode: z.enum(["accept-edits", "auto", "full"]),
  serviceTier: z.string().min(1).max(200).optional(),
}).strict();

export const agentChoiceSchema = agentExecutionSchema.omit({ permissionMode: true });

export const knobsSchema = z.object({
  singleKeyShortcuts: z.boolean(), returnToOverview: z.boolean(), foldViewedFiles: z.boolean(), foldGeneratedFiles: z.boolean(),
  localDiffChanges: z.boolean(), sendToThread: z.boolean(), openInEditor: z.boolean(), reviewCommandInThreads: z.boolean(),
  requirements: z.boolean(), codeOwners: z.boolean(), ciInCode: z.boolean(),
  commentKeys: z.boolean(), removalReasons: z.boolean(), moveToSummary: z.boolean(),
  askAboutSelection: z.boolean(), approveGuard: z.boolean(),
  approveGuardPace: z.number().int().min(KNOB_RANGES.approveGuardPace.min).max(KNOB_RANGES.approveGuardPace.max),
  approveGuardTestsPace: z.number().int().min(KNOB_RANGES.approveGuardTestsPace.min).max(KNOB_RANGES.approveGuardTestsPace.max),
  approveGuardDocsPace: z.number().int().min(KNOB_RANGES.approveGuardDocsPace.min).max(KNOB_RANGES.approveGuardDocsPace.max),
  preExistingFindings: z.boolean(), agentCoverage: z.boolean(), testWeakening: z.boolean(), lockfileDigest: z.boolean(),
  runAutomaticReview: z.boolean(), recheckOnNewCommits: z.boolean(),
  digDeeper: z.boolean(), checkFailureActions: z.boolean(),
  stopGenerating: z.boolean(),
  mentionsWake: z.boolean(), prepareOnReturn: z.boolean(), runReReviewCheck: z.boolean(), trackReviewedPrs: z.boolean(),
  alertGuides: z.boolean(), alertTurns: z.boolean(),
  reviewMd: z.boolean(), paletteCommands: z.boolean(),
  unattendedAgents: z.boolean(),
  reviewAgentActs: z.boolean(), reviewChangesLine: z.boolean(), trackOwnPrs: z.boolean(),
}).strict();

export const focusLabelSchema = z.string().trim().regex(/^[\p{L}\p{N} ._-]{1,24}$/u);

export const focusSchema = z.object({
  id: z.string().min(1).max(200), label: focusLabelSchema, enabled: z.boolean(),
  template: z.string().min(1).max(200).optional(),
  instructions: z.string().max(8000).optional(),
  agent: agentExecutionSchema.omit({ hostId: true, permissionMode: true }).nullable().default(null),
});

export const focusSettingsSchema = z.object({
  enabled: z.boolean(),
  allowFullPermissions: z.boolean().optional(),
  githubLabel: z.boolean(),
  mergeEffort: z.enum(["same", "high"]),
  focuses: z.array(focusSchema).max(12)
    .refine((focuses) => focuses.filter((focus) => focus.enabled).length <= 4)
    .refine((focuses) => focuses.every((focus) => focusInstructions(focus).trim()), "Focus instructions must not be blank.")
    .refine((focuses) => new Set(focuses.map((focus) => focus.id)).size === focuses.length)
    .refine((focuses) => new Set(focuses.map((focus) => focus.label.toLowerCase())).size === focuses.length),
});

/** Each invalid field takes its default. Unknown fields are dropped on read and save, as in readPreferences. */
export function readFocusSettings(saved: unknown): FocusSettings {
  let value = saved;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { value = {}; } }
  const record = value && typeof value === "object" && !Array.isArray(value) ? { ...value as Record<string, unknown> } : {};
  if (Array.isArray(record.focuses)) record.focuses = record.focuses.flatMap((focus: unknown) => {
    if (!focus || typeof focus !== "object" || Array.isArray(focus)) return [];
    const fields = focus as Record<string, unknown>;
    if (!focusSchema.shape.id.safeParse(fields.id).success || !focusSchema.shape.label.safeParse(fields.label).success) return [];
    const defaults: Record<string, unknown> = { enabled: false, agent: null };
    const normalized = focusSchema.parse(Object.fromEntries(Object.entries(focusSchema.shape).map(([key, schema]) => {
      const parsed = schema.safeParse(fields[key]);
      return [key, parsed.success ? parsed.data : defaults[key]];
    }).filter(([, value]) => value !== undefined)));
    return focusInstructions(normalized).trim() ? [normalized] : [];
  });
  return Object.fromEntries(Object.entries(focusSettingsSchema.shape).map(([key, schema]) => {
    const parsed = schema.safeParse(record[key]);
    return [key, parsed.success ? parsed.data : structuredClone(defaultFocusSettings[key as keyof FocusSettings])];
  }).filter(([, value]) => value !== undefined)) as unknown as FocusSettings;
}

export const preferencesSchema = z.object({
  guideDetail: z.enum(["concise", "standard", "detailed"]),
  guideInstructions: z.string().max(12000),
  assistantInstructions: z.string().max(ASSISTANT_INSTRUCTIONS_LIMIT),
  automaticReview: z.string().max(12000),
  diffLayout: z.enum(["split", "unified"]),
  newFiles: z.enum(["file", "diff"]),
  markdownFiles: z.enum(["source", "rendered"]),
  rereviewShows: z.enum(["since", "all"]),
  guideAgent: agentExecutionSchema.nullable(),
  assistantAgent: agentExecutionSchema.nullable(),
  implementationAgent: agentExecutionSchema.nullable(),
  wakeOnReplies: z.enum(["questions", "any"]),
  pushChecks: z.enum(["off", "progress", "ready"]),
  trackGithubReviews: z.boolean(),
  trackTeamRequests: z.boolean(),
  autoStartRepos: z.array(z.string().trim().toLowerCase().regex(REPO_PATTERN, "Use owner/repo, owner/*, or *.")).max(AUTO_START_REPOS_LIMIT),
  verificationPrompt: z.string().max(12000),
  unattendedAuthors: z.enum(["members", "anyone"]),
  runRepoChecks: z.boolean(),
  threadListReviews: z.boolean(),
  skipNitpicks: z.object({ others: z.boolean(), own: z.boolean() }).strict(),
  knobs: knobsSchema,
  focuses: focusSettingsSchema,
}).strict();

/** Saved knobs as they read now: each missing or invalid one takes its default, and unknown ones are dropped. Takes the column's JSON text, an object, or null. */
export function readKnobs(saved: unknown): Knobs {
  let value = saved;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { value = {}; } }
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return Object.fromEntries(Object.entries(knobsSchema.shape).map(([key, schema]) => {
    const parsed = schema.safeParse(record[key]);
    return [key, parsed.success ? parsed.data : defaultKnobs[key as KnobId]];
  })) as unknown as Knobs;
}

// Saved only while they differ from their defaults, so a release that changes one's default, as a 1.8.1 that turns the
// review agent's posting off would, or one that tunes 1.12.0's paces for tests and docs, reaches everyone who left it as it
// was, Settings saved or not.
const SAVED_WHEN_CHANGED: readonly KnobId[] = ["reviewAgentActs", "reviewChangesLine", "trackOwnPrs", "approveGuardTestsPace", "approveGuardDocsPace"];

/** The knobs as the column keeps them: 1.8.0's switches only while they differ from their defaults. */
export function savedKnobs(knobs: Knobs): Partial<Knobs> {
  return Object.fromEntries(Object.entries(knobs).filter(([id, value]) => !SAVED_WHEN_CHANGED.includes(id as KnobId) || value !== defaultKnobs[id as KnobId]));
}

/** The knobs in the column's JSON text that this version doesn't know, as saved. */
export function unknownKnobs(saved: string | null): Record<string, unknown> {
  let value: unknown = null;
  try { value = saved === null ? null : JSON.parse(saved); } catch { /* none */ }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key]) => !Object.hasOwn(knobsSchema.shape, key)));
}

/**
 * Saved settings as they read now: missing or invalid fields take their defaults, unknown ones are dropped, and older
 * defaults read as the current ones. `knobs` and `focuses` are columns; without them, the saved fields are read.
 */
export function readPreferences(saved: Partial<ReviewPreferences>, knobs?: unknown, focuses?: unknown): ReviewPreferences {
  const record: Record<string, unknown> = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  const shape = preferencesSchema.shape;
  const fields = Object.keys(shape).filter((key) => key !== "knobs" && key !== "focuses") as Exclude<keyof ReviewPreferences, "knobs" | "focuses">[];
  // Each field on its own, so one invalid value doesn't break every read of settings.
  const preferences = { ...Object.fromEntries(fields.map((key) => {
    let value = record[key];
    // Assistant instructions saved before their cap are cut to fit it.
    if (key === "assistantInstructions" && typeof value === "string") value = value.slice(0, ASSISTANT_INSTRUCTIONS_LIMIT);
    // One bad repository pattern drops only itself.
    if (key === "autoStartRepos" && Array.isArray(value)) value = value.flatMap((item) => { const parsed = shape.autoStartRepos.element.safeParse(item); return parsed.success ? [parsed.data] : []; }).slice(0, 50);
    const parsed = shape[key].safeParse(value);
    return [key, parsed.success ? parsed.data : shape[key].parse(defaultPreferences[key])];
  })), knobs: readKnobs(knobs !== undefined ? knobs : record.knobs), focuses: readFocusSettings(focuses !== undefined ? focuses : record.focuses) } as ReviewPreferences;
  if ([AUTOMATIC_REVIEW_BEFORE_SUMMARY, AUTOMATIC_REVIEW_BEFORE_PRECISION, AUTOMATIC_REVIEW_BEFORE_EVIDENCE, AUTOMATIC_REVIEW_BEFORE_NITS].includes(preferences.automaticReview)) preferences.automaticReview = defaultPreferences.automaticReview;
  if (preferences.verificationPrompt === VERIFICATION_PROMPT_BEFORE_OPEN_THREADS) preferences.verificationPrompt = defaultPreferences.verificationPrompt;
  return preferences;
}

/** The automatic review's prompt, or "" when the knob or a blank prompt turns it off. */
export function automaticReviewPrompt(preferences: ReviewPreferences): string {
  return preferences.knobs.runAutomaticReview ? preferences.automaticReview.trim() : "";
}

/** The re-review check's prompt, or "" when the knob or a blank prompt turns it off. */
export function reReviewCheckPrompt(preferences: ReviewPreferences): string {
  return preferences.knobs.runReReviewCheck ? preferences.verificationPrompt.trim() : "";
}

export interface PreferencesRecord { preferences: ReviewPreferences; revision: number; }
export interface ReviewerNotesRecord { body: string; revision: number; }

type SpawnExecution = Pick<Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0],
  "providerId" | "model" | "reasoningLevel" | "permissionMode" | "serviceTier" | "executionInputSources">;

/**
 * Spawn fields for an agent selection; none for the project's remembered
 * defaults. Without a permission mode, bb resolves the provider's default.
 */
export function spawnExecution(agent: (Omit<AgentExecution, "permissionMode"> & Partial<Pick<AgentExecution, "permissionMode">>) | null): SpawnExecution {
  if (!agent) return {};
  const explicit = "explicit" as const;
  return {
    // The SDK's types list the reasoning levels it knew; bb takes a provider's own.
    providerId: agent.providerId, model: agent.model, reasoningLevel: agent.reasoningLevel as SpawnExecution["reasoningLevel"],
    ...(agent.permissionMode ? { permissionMode: agent.permissionMode } : {}),
    ...(agent.serviceTier ? { serviceTier: agent.serviceTier } : {}),
    // Unsourced values are replaced with the project's remembered defaults.
    executionInputSources: {
      providerId: explicit, model: explicit, reasoningLevel: explicit,
      ...(agent.permissionMode ? { permissionMode: explicit } : {}),
      ...(agent.serviceTier ? { serviceTier: explicit } : {}),
    },
  };
}

export function guidePreferencesPrompt(preferences: ReviewPreferences): string {
  const detail = {
    concise: "Concise guide: use two short sentences per chapter and brief file summaries.",
    standard: "Standard guide: explain each chapter's change, motivation, and key implications in 2–6 sentences.",
    detailed: "Detailed guide: explain behavioral implications, important contracts, risks, and what deserves a closer read. Use up to six substantive sentences per chapter; keep low-signal changes brief.",
  }[preferences.guideDetail];
  return `${detail}\n${preferences.guideInstructions.trim() ? `Reviewer’s guide instructions:\n${preferences.guideInstructions.trim()}\n` : ""}Keep the required guide schema, exact file coverage, target key, and generation ID unchanged.`;
}

export function assistantPreferencesPrompt(preferences: ReviewPreferences): string {
  return `Current reviewer preferences (replace any earlier preferences):\n${preferences.assistantInstructions.trim().slice(0, ASSISTANT_INSTRUCTIONS_LIMIT) || "Answer concisely, ground claims in the diff, and explain uncertainty. Keep draft comments terse."}`;
}

/** How a review takes Nits, from Settings' Skip nitpicks by whose change it is: left out, at most 5, or every one on your own change. */
export type NitPolicy = "skip" | "capped" | "all";

/** Your own change: a local review, a PR's that began as one, or a PR you wrote; one the sync hasn't placed yet is someone else's. */
export const ownChange = (review: Pick<ReviewMeta, "kind" | "feature" | "ownPr"> | null | undefined): boolean => yoursByFolder(review) || review?.ownPr === true;

export function nitPolicy(preferences: Pick<ReviewPreferences, "skipNitpicks">, review: Pick<ReviewMeta, "kind" | "feature" | "ownPr"> | null | undefined): NitPolicy {
  const own = ownChange(review);
  if (own ? preferences.skipNitpicks.own : preferences.skipNitpicks.others) return "skip";
  return own ? "all" : "capped";
}

/** The review agent's rule for Nits. */
export function nitpickRule(policy: NitPolicy): string {
  return {
    skip: "Skip nitpicks; a ticket id or unclear wording in a comment the diff adds is Should fix.",
    capped: "Draft at most 5 confirmed nitpicks as Nits, after everything more severe.",
    all: "The reviewer's own change: draft every confirmed nitpick as a Nit, uncapped.",
  }[policy];
}

/** Whether a repository ("owner/repo") matches one of the auto-start patterns. */
export function matchesRepo(patterns: readonly string[], repo: string | undefined): boolean {
  if (!repo) return false;
  const name = repo.toLowerCase();
  return patterns.some((pattern) => pattern === "*" || pattern === name || pattern === `${name.split("/")[0]}/*`);
}
