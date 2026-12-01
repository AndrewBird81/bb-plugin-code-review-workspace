import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { MainThread, ReviewMeta } from "./store";
import { callGit, folderHas } from "./env-diff";
import { machineStatus } from "./machines";
import { isLocal, linesOf, postedBody, sameLocation, type CommentLocation, type DraftComment } from "./draft";
import { runGh } from "./gh";
import { patchRows, splitPatchByFile } from "./patch";
import { spawnExecution } from "./preferences";
import type { AsyncStore } from "./store-queue";
import { inlineCode, untrusted } from "./untrusted";
import { reviewIdentity, threadLine, type ReviewPlace } from "../lib/review-identity";
import { yoursByFolder } from "../lib/fixer";
import { placeFacts, remoteRepo, reviewPlaces, settleProject } from "./review-places";

/** A review with where its code is (src/review-places.ts), as its messages name it. */
export type Placed = ReviewMeta & { place?: ReviewPlace | null };

/** `review` with its place among your reviews; read outside the store's lock, as it asks bb. */
export async function placed(bb: BbPluginApi, store: AsyncStore, review: ReviewMeta): Promise<Placed> {
  const all = await store.listReviews();
  return { ...review, place: reviewPlaces(await placeFacts(bb, all), all).get(review.targetKey) ?? null };
}

const MAX_CODE_LINES = 40;

/** A comment as the fix thread reads it; a range comment also has its first line. */
export type FixComment = Pick<DraftComment, "file" | "line" | "side" | "severity" | "body" | "introduced"> & { startLine?: number; startSide?: "LEFT" | "RIGHT" };

/** Whether the change is yours: a local review, a folder's review that became its PR, or your own PR, a folder there or not. */
export async function isOwnChange(review: ReviewMeta): Promise<boolean> {
  if (yoursByFolder(review)) return true;
  if (typeof review.ownPr === "boolean") return review.ownPr;
  if (!review.author) return false;
  // The sync knows once it has read the PR; before that, ask gh who you are.
  const login = await runGh(["api", "user", "--jq", ".login"]).then((r) => r.code === 0 ? r.stdout.trim() : "", () => "");
  return !!login && login.toLowerCase() === review.author.toLowerCase();
}

/** The diff lines a comment is on, from its first line to its last, with their +/-/space prefixes. */
export function codeAt(patch: string, comment: Pick<FixComment, "file" | "line" | "side" | "startLine" | "startSide">): string {
  const file = splitPatchByFile(patch).find((f) => f.path === comment.file);
  if (!file) return "";
  const rows = patchRows(file.text).flatMap((row) => "oldLine" in row ? [row] : []);
  const find = (side: DraftComment["side"], line: number) => rows.findIndex((row) => side === "LEFT" ? row.kind !== "+" && row.oldLine === line : row.kind !== "-" && row.newLine === line);
  const end = find(comment.side, comment.line);
  const start = comment.startLine === undefined ? end : find(comment.startSide ?? comment.side, comment.startLine);
  if (start < 0 || end < 0) return "";
  const lines = rows.slice(Math.min(start, end), Math.max(start, end) + 1).map((row) => row.text);
  return [...lines.slice(0, MAX_CODE_LINES), ...(lines.length > MAX_CODE_LINES ? ["…"] : [])].join("\n");
}

/** A fenced block that no backtick run in `code` closes early. */
export function fenced(code: string, lang: string): string {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
}

/** A PR's title, the author's words, on one line and quoted, so it reads as data: "Fix login race". */
const quoted = (title: string) => JSON.stringify(title.replace(/\s+/g, " ").trim());

/**
 * Which review is talking, first, as the thread may hear from several: 'Review api#4512 "Fix login race", from Code
 * Review Workspace:', by the PR's title, which agents keep, not your name for it. A local review's adds its machine
 * and folder: a folder's review its own, a checkout's the bb server's.
 */
export function header(review: Placed): string {
  const machine = review.kind === "ref" && review.place?.machine;
  const path = review.place?.path ?? review.cwd;
  return `Review ${reviewIdentity(review).id}${review.title ? ` ${quoted(review.title)}` : ""}${machine ? ` on ${machine}${path ? ` in \`${path}\`` : ""}` : ""}, from Code Review Workspace:`;
}

/**
 * The review's header, then where the fix thread works: the PR's branch, a folder's branch with its uncommitted and new
 * files, or a local review's diff and its head. `lead` "feedback": what follows is others' feedback on GitHub, to address.
 */
export function where(review: Placed, branch = branchLine(review), lead?: "feedback"): string {
  const what = review.kind === "pr" ? `${review.repo} PR #${review.number}${review.title ? `, ${quoted(review.title)}` : ""}`
    : review.feature ? `the changes on \`${review.feature.branch}\` against \`${review.feature.baseRef}\`, uncommitted and new files included`
    : `\`git diff ${review.gitRef}\`${review.cwd ? ` in \`${review.cwd}\`` : ""}`;
  return [header(review), lead === "feedback" ? `Address this feedback on ${what}.` : `Fix these comments from my review of ${what}.`, branch].join("\n");
}

const reviewedCommit = (review: Pick<ReviewMeta, "headSha">) => review.headSha ? ` I reviewed commit \`${review.headSha.slice(0, 7)}\`.` : "";

/** Which branch to work on: the PR's, and the commit reviewed; a folder's; or a local review's diff's head. */
export function branchLine(review: Placed): string {
  if (review.kind === "pr") return `Check out the branch \`${review.head}\`, or stay on it if it's already checked out.${reviewedCommit(review)}`;
  if (review.feature) return `Stay on \`${review.feature.branch}\`.`;
  const head = review.gitRef?.split(/\.{2,3}/)[1];
  return head && head !== "HEAD" ? `Check out \`${head}\`, or stay on it if it's already checked out.` : "Stay on the branch checked out there.";
}

const checkoutStatus = z.record(z.string(), z.object({
  outcome: z.string(),
  workspace: z.object({ branch: z.object({ currentBranch: z.string().nullable() }) }).optional(),
}));
/** The Git plugin caps a status call at 200 keys. */
const STATUS_BATCH = 200;

/** Find the PR branch in the review's project now, without binding the review or moving its recipient. */
export async function checkedOutBranchLine(bb: BbPluginApi, review: ReviewMeta, recipientEnvironmentId: string | null): Promise<string | null> {
  const { projectId, head, headSha, repo } = review;
  if (review.kind !== "pr" || !projectId || !head || !repo) return null;
  const [envs, project] = await Promise.all([
    bb.sdk.environments.list({ projectId, status: "ready" }),
    (async () => bb.sdk.projects.get({ projectId }))().catch(() => null),
  ]);
  const remote = project?.gitRemoteUrl?.trim();
  const sameRepo = review.headFork == null && !!remote && /^(?:https?:\/\/|ssh:\/\/(?:[^/@]+@)?|[^/@]+@)github\.com[/:]/i.test(remote)
    && remoteRepo(remote)?.toLowerCase() === repo.toLowerCase();
  // A PR URL can be opened from any project. For a fork or a different remote, require the reviewed commit here.
  if (!sameRepo && !headSha) return null;

  // Prefer the recipient's own checkout, then its machine; ids break ties on duplicate checkouts.
  const recipientHost = envs.find((env) => env.id === recipientEnvironmentId)?.hostId;
  const rank = (env: (typeof envs)[number]) => env.id === recipientEnvironmentId ? 0 : env.hostId === recipientHost ? 1 : 2;
  const candidates = envs.flatMap((env) => env.status === "ready" && env.isGitRepo && env.path && env.hostLifecycle === "active"
    && (env.lifecycle.phase === "active" || env.lifecycle.phase === "retiring") ? [{ ...env, path: env.path }] : [])
    .sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
  for (let i = 0; i < candidates.length; i += STATUS_BATCH) {
    const batch = candidates.slice(i, i + STATUS_BATCH);
    // Read the actual branch on each host; the environment's branch name can lag a checkout.
    const rows = await callGit(bb, "status", { keys: batch.map((env) => env.id) }, checkoutStatus);
    for (const env of batch) {
      const row = rows[env.id];
      if (row?.outcome !== "available" || row.workspace?.branch.currentBranch !== head) continue;
      if (!sameRepo && (!headSha || !await folderHas(bb, env.id, headSha))) continue;
      const machine = (await machineStatus(bb, env.hostId).catch(() => null))?.name ?? env.hostId;
      const place = `in ${inlineCode(env.path)} on ${inlineCode(machine)}`;
      const branch = inlineCode(head);
      return (env.id === recipientEnvironmentId ? `Stay on ${branch} ${place}.`
        : `Work on ${branch} ${place}, or spawn a worker in BB environment ${inlineCode(env.id)}. Don't check out the branch here.`) + reviewedCommit(review);
    }
  }
  return null;
}

/**
 * One comment as a fix thread reads it: where it is, its lines' code, and its words as they would post (`preExisting`,
 * Settings' Keep pre-existing problems apart, marks a problem the PR didn't introduce). With `id`, it leads with the id
 * the thread reports on; with `author`, someone else's code is fenced as theirs, to read as data.
 */
export function commentText(comment: FixComment, patch: string, stale: readonly CommentLocation[], preExisting = false, { id, author }: { id?: string; author?: string | null } = {}): string {
  const cross = comment.startLine !== undefined && (comment.startSide ?? comment.side) !== comment.side;
  const at = `${id ? `${id} · ` : ""}\`${comment.file}:${linesOf(comment)}\`${cross ? ` (old line ${comment.startLine} to new line ${comment.line})` : comment.side === "LEFT" ? " (old line)" : isLocal(comment) ? " (in the folder, not on GitHub yet)" : ""}`;
  if (stale.some((s) => sameLocation(s, comment))) return `${at}, written against an older diff, so the line may have moved:\n${postedBody(comment, preExisting)}`;
  const code = codeAt(patch, comment);
  if (!code) return `${at}\n${postedBody(comment, preExisting)}`;
  const block = fenced(code, "diff");
  return `${at}\n${author !== undefined ? untrusted(`${author ? `@${author}` : "the author"}'s code`, block) : block}\n${postedBody(comment, preExisting)}`;
}

/** What a fresh thread is told about GitHub; one let push when done, all but the push. */
export const GUARD = "Don't push, open or update a PR, or change anything on GitHub unless I ask in this thread.";
export const GUARD_BUT_PUSH = "Don't open or update a PR, or change anything else on GitHub, unless I ask in this thread.";

/**
 * A new fix thread's first message: where to work, each comment with its lines' code, and what not to do. `preExisting`
 * (Settings' Keep pre-existing problems apart): each comment reads as it would post, a problem the PR didn't introduce
 * marked so.
 */
export function fixMessage(review: Placed, comments: readonly FixComment[], patch: string, stale: readonly CommentLocation[], preExisting = false): string {
  return [where(review), ...comments.map((comment) => commentText(comment, patch, stale, preExisting)), GUARD].join("\n\n");
}

/** What a call that starts a code-writing thread may choose for it, past the Implementation agent: its machine, provider, model and effort. */
export interface ExecutionChoice { hostId?: string; providerId?: string; model?: string; reasoningLevel?: string }

type Spawn = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];

/**
 * What a thread the plugin starts to write code runs on: the call's choice, over Settings' Implementation agent, over
 * the project's defaults, never the review agent's. `execution`, what it ran on when anything was chosen, for the
 * review's record; `hostId`, the machine chosen, if any.
 */
export async function implementationExecution(bb: BbPluginApi, store: AsyncStore, projectId: string, choice: ExecutionChoice = {}): Promise<{ spawn: ReturnType<typeof spawnExecution>; execution?: MainThread["execution"]; hostId?: string }> {
  const agent = (await store.getPreferences()).preferences.implementationAgent;
  const hostId = choice.hostId ?? agent?.hostId;
  const asked = !!(choice.providerId || choice.model || choice.reasoningLevel);
  const record = (e: { providerId: string; model: string; reasoningLevel: string }) => ({ ...hostId ? { hostId } : {}, providerId: e.providerId, model: e.model, reasoningLevel: e.reasoningLevel });
  const other = !!choice.providerId && choice.providerId !== (agent?.providerId ?? undefined);
  // A provider of its own needs its model and effort: another provider's mean nothing to it.
  if (choice.providerId && other && (!choice.model || !choice.reasoningLevel)) {
    const defaults = agent ? null : await bb.sdk.projects.defaultExecutionOptions({ projectId }).catch(() => null);
    if (!defaults || defaults.providerId !== choice.providerId) throw new Error(`Pass --model and --effort with --provider ${choice.providerId}: the default agent's model and effort are another provider's.`);
  }
  const defaults = agent ?? await bb.sdk.projects.defaultExecutionOptions({ projectId }).catch(() => null);
  if (!defaults && !(choice.providerId && choice.model && choice.reasoningLevel)) {
    throw new Error("bb has no default agent for the review's project. Choose an agent for the Implementation agent in Review settings, or pass --provider, --model and --effort.");
  }
  if (!asked) return { spawn: spawnExecution(agent), ...agent ? { execution: record(agent) } : {}, ...hostId ? { hostId } : {} };
  const same = !choice.providerId || choice.providerId === defaults?.providerId;
  const chosen = {
    providerId: choice.providerId ?? defaults!.providerId, model: choice.model ?? (same ? defaults!.model : ""), reasoningLevel: choice.reasoningLevel ?? (same ? defaults!.reasoningLevel : ""),
    ...same && defaults?.permissionMode ? { permissionMode: defaults.permissionMode } : {},
  };
  return { spawn: spawnExecution(chosen), execution: record(chosen), ...hostId ? { hostId } : {} };
}

/** What a thread the plugin starts to fix comments runs on: Settings' Implementation agent, or else the project's defaults. */
export async function fixerExecution(bb: BbPluginApi, store: AsyncStore, projectId: string) {
  return (await implementationExecution(bb, store, projectId)).spawn;
}

/**
 * `environment` on machine `hostId`: a new worktree's on that machine; the project's default place, a new worktree of
 * its default branch there. A folder that's there already stays where it is.
 */
export function onMachine(environment: Spawn["environment"], hostId: string | undefined): Spawn["environment"] {
  if (!hostId || !environment) return environment;
  if (environment.type === "host") return { ...environment, hostId };
  if (environment.type === "project-default") return { type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } };
  return environment;
}

/** A fix thread's title, as you named the review, its id first, so its notifications say which review: "Fixes for api#4512 · Fix login race", on one line and cut to 80 characters. */
export const fixerTitle = (review: Placed, guideTitle?: string | null) => `Fixes for ${threadLine(reviewIdentity(review, guideTitle))}`;

/** Why a Send or a fix thread for someone else's PR asks first: it's theirs, and your review on GitHub isn't touched. */
export const theirPr = (review: ReviewMeta) => `This is ${review.author ? `@${review.author}’s` : "someone else’s"} PR, not yours. Your review on GitHub stays as it is.`;

/**
 * Why `kept` comments not on GitHub yet, alone, weren't `sent` or `started` to a thread at the PR's head, which hasn't
 * their lines: only a main thread in their folder takes them, with Send comments to the main thread on (`sendOn`).
 */
export const onlyLocal = (kept: number, not: "sent" | "started", sendOn = true) => `Not ${not}: ${kept === 1
  ? `it isn’t on GitHub yet. ${sendOn ? "Change Main thread to a thread in its folder to send it." : "It stays in the draft: turn on Send comments to the main thread in Settings to send it to a thread in its folder."}`
  : `they aren’t on GitHub yet. ${sendOn ? "Change Main thread to a thread in their folder to send them." : "They stay in the draft: turn on Send comments to the main thread in Settings to send them to a thread in their folder."}`}`;

/**
 * Start a visible thread in the review's project that fixes the draft comments at `picked`, on the
 * review agent's execution or else the project's. On someone else's PR it warns first, and `force` starts it. A comment
 * not on GitHub yet stays out, as the thread checks out the PR's head, which hasn't its line (`keptLocal`). The draft
 * stays as it is.
 */
export async function startFixThread(bb: BbPluginApi, store: AsyncStore, targetKey: string, picked: readonly CommentLocation[], force = false): Promise<{ ok: true; threadId: string; title: string; keptLocal?: number } | { ok: false; warning: string; offers: ["anyway"] }> {
  // A thread it starts starts in the PR's repo's project.
  await settleProject(bb, store, targetKey);
  const review = await store.getReview(targetKey);
  if (!review) throw new Error("This review no longer exists.");
  if (!force && !(await isOwnChange(review))) return { ok: false, warning: `${theirPr(review)} Start a thread to fix it anyway?`, offers: ["anyway"] };
  if (!review.projectId) throw new Error("This review has no associated project; re-run `bb review` inside a project.");
  // What the message says, read in one turn.
  const { chosen, patch, stale, preExistingFindings, sendOn, guideTitle } = await store.exclusive(async (tx) => {
    const { preferences } = await tx.getPreferences();
    return {
      chosen: (await tx.getDraft(targetKey)).comments.filter((comment) => picked.some((at) => sameLocation(at, comment))),
      patch: await tx.patch(targetKey), stale: await tx.staleDraftComments(targetKey),
      preExistingFindings: preferences.knobs.preExistingFindings, sendOn: preferences.knobs.sendToThread, guideTitle: (await tx.getGuide(targetKey))?.title,
    };
  });
  const comments = chosen.filter((comment) => !isLocal(comment));
  const keptLocal = chosen.length - comments.length;
  if (!comments.length) throw new Error(keptLocal ? onlyLocal(keptLocal, "started", sendOn) : "Those comments are no longer in the draft.");
  const execution = await fixerExecution(bb, store, review.projectId);
  const shown = await placed(bb, store, review);
  // Its message names the PR by its title.
  const title = fixerTitle(shown, guideTitle);
  try {
    const thread = await bb.sdk.threads.spawn({
      projectId: review.projectId, environment: { type: "project-default" },
      prompt: fixMessage(shown, comments, patch, stale, preExistingFindings),
      title,
      ...execution,
    });
    return { ok: true, threadId: thread.id, title, ...keptLocal ? { keptLocal } : {} };
  } catch (error) {
    throw new Error(`Couldn’t start the thread: ${error instanceof Error ? error.message : String(error)}`);
  }
}
