// A local review's diff, read from its folder on whichever machine it's on through bb's Git plugin (`bb git files`,
// `bb git patch`): committed, uncommitted and untracked changes against the folder's real base, which is, in order:
// 1. the base of the branch's PR, when it has one, as GitHub diffs it;
// 2. else the base you chose for the review (`bb review --base`, Diff options' Base);
// 3. else, of bb's merge base for the folder (`mergeBaseBranch`, what a worktree was made from), the branch it was made
//    from (`baseBranch`), its default branch and their copies on origin, and the heads of the repo's open PRs the
//    folder's head is built on (a stacked branch's parent), the one the branch left last: the fewest commits since it,
//    so a local main not pulled lately doesn't show what's merged since as new.
// A base that's gone from the folder, as a parent branch squash-merged and deleted, gives way to the commit the review
// last read it at, while the folder's head still has it, and the review says so.
// Secret-looking untracked files, binaries and huge diffs stay out of the patch, so out of the store and away from
// agents, until the reviewer includes them. Tracked (committed or staged) secret-looking files show, flagged.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ensureGitHeaders } from "./patch";
import { machineStatus } from "./machines";
import type { FeatureReview } from "./store";
import { DETACHED, isSecretPath, symlinkTarget, type HiddenFile } from "../lib/folder-files";
import type { runGh } from "./gh";

export const GIT_PLUGIN = "bb--git";
type Environment = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;

export { DETACHED, flaggedFileNotice, hiddenFileNotice, isSecretPath, type HiddenFile } from "../lib/folder-files";

export type FeatureDiff =
  | {
    outcome: "available";
    /** Every shown file's diff, with git headers. */
    patch: string;
    /** Each changed file's revision, hidden ones too, by path, as bb gave it: an edit to the file changes it. */
    revisions: Record<string, string>;
    hidden: HiddenFile[];
    /** Committed files that look like secrets: shown, and worth a warning. */
    flagged: string[];
    /** What the diff is against, as the folder names it (a branch, or a commit), and where the branch left it. */
    base: string;
    mergeBaseRef: string;
    /** Where the base came from: the branch's PR, the base you chose, or the automatic one. */
    baseFrom: BaseFrom;
    /** The base is gone from the folder, and what the diff is against instead; null when it's there. */
    baseNotice: string | null;
    /** The commits the folder's head has since it left the base, read once here so the page's base chip needs no git; null when bb can't say. */
    baseCommits: number | null;
    /** What the diff was read against when it isn't `base`: the commit where the branch left a base that's gone. */
    baseUsed: string | null;
    /** Why the diff is incomplete, for the review to say; null when it's whole. */
    notice: string | null;
    /** The branch's PR, as bb's GitHub PR status plugin said; absent for none, or when it couldn't say. */
    pr?: FolderPr;
  }
  | FolderUnread;

/**
 * Why a folder wasn't read. offline: its machine isn't connected. gone: bb removed it. paused: it's on another branch
 * than the review's, `branch` (null for none). unavailable: anything else.
 */
export type FolderUnread = { outcome: "offline" | "gone" | "unavailable"; message: string } | { outcome: "paused"; branch: string | null; message: string };

/** A folder's branch's PR, as bb's GitHub PR status plugin says it. */
export type FolderPr = z.infer<typeof folderPr>;

/**
 * Where a local review keeps the revisions and hidden files of its diff (saveSnapshotFiles): by the stored patch's hash,
 * so another patch never reads them. None kept means they're unknown.
 */
export const diffFilesHead = (patchHash: string) => `diff:${patchHash}`;

/** bb gives each file's diff up to 512 KB; past this much in all, the rest stay out, as a local diff stops at 64 MB. */
const MAX_PATCH_BYTES = 64 * 1024 * 1024;
/** Keys the Git plugin takes in one patches call. */
const PATCH_BATCH = 50;

const failure = z.object({ outcome: z.literal("unavailable"), failure: z.object({ code: z.string(), message: z.string() }) });
const notGit = z.object({ outcome: z.literal("not_applicable"), message: z.string() });
const filePatch = z.object({ path: z.string(), patch: z.string(), truncated: z.boolean() });
const filesOutput = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("available"),
    files: z.array(z.object({
      path: z.string(), previousPath: z.string().nullable(), changeKind: z.string(), binary: z.boolean(),
      origin: z.enum(["tracked", "untracked"]), loadMode: z.enum(["auto", "on_demand", "too_large"]), revision: z.string(),
    })),
    truncated: z.boolean(),
    mergeBaseRef: z.string().nullable(),
    initialPatches: z.array(filePatch),
  }),
  notGit, failure,
]);
const patchesOutput = z.record(z.string(), z.discriminatedUnion("outcome", [z.object({ outcome: z.literal("available"), patch: filePatch }), notGit, failure]));
const folderPr = z.object({ baseRefName: z.string(), number: z.number().int().optional(), url: z.string().optional(), headRefName: z.string().optional(), state: z.string().optional() });
const pullRequestsOutput = z.record(z.string(), z.object({ outcome: z.string(), pullRequest: folderPr.optional() }));
type ChangedFile = Extract<z.infer<typeof filesOutput>, { outcome: "available" }>["files"][number];

/** Call one of bb's Git plugin's RPC methods. */
export function callGit<T>(bb: BbPluginApi, method: string, input: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]["input"], outputSchema: z.ZodType<T>): Promise<T> {
  return bb.sdk.plugins.callRpc({ pluginId: GIT_PLUGIN, method, input, outputSchema });
}

const statusOutput = z.object({ outcome: z.string(), workspace: z.object({
  checkout: z.object({ headSha: z.string().nullable().optional() }).optional(),
  mergeBase: z.object({ behindCount: z.number().optional(), commits: z.array(z.object({ sha: z.string() })).optional() }).nullable().optional(),
}).optional() });
const branchesOutput = z.object({ selectedBranch: z.object({ name: z.string(), kind: z.string() }).nullable() });
const branchListOutput = z.object({ branches: z.array(z.string()), branchesTruncated: z.boolean().optional() });
const aheadOutput = z.object({ outcome: z.string(), workspace: z.object({ mergeBase: z.object({ aheadCount: z.number(), behindCount: z.number().optional(), baseRef: z.string().nullable().optional() }).nullable().optional() }).optional() });

/** Whether the folder has commit `sha`: nothing in it is missing from the folder's head. False when bb can't say. */
export async function folderHas(bb: BbPluginApi, environmentId: string, sha: string): Promise<boolean> {
  const read = await callGit(bb, "workspaceStatus", { environmentId, mergeBaseBranch: sha }, statusOutput).catch(() => null);
  return read?.outcome === "available" && read.workspace?.mergeBase?.behindCount === 0;
}

/**
 * Whether commit `sha` is one of the folder's head's own since `base`, so `base` hasn't it, nor `origin/<base>` where the
 * folder has that, as a local base not fetched since may not. False when bb can't say of `base`.
 */
export async function folderHasSince(bb: BbPluginApi, environmentId: string, base: string, sha: string): Promise<boolean> {
  /** Null when bb has no merge base with `ref`, as for a ref the folder hasn't. */
  const since = async (ref: string) => {
    const read = await callGit(bb, "workspaceStatus", { environmentId, mergeBaseBranch: ref }, statusOutput).catch(() => null);
    const mergeBase = read?.outcome === "available" ? read.workspace?.mergeBase : null;
    return mergeBase ? !!mergeBase.commits?.some((commit) => commit.sha === sha) : null;
  };
  return await since(base) === true && (base.startsWith("origin/") || await since(`origin/${base}`) !== false);
}

/** The folder's head commit; null when bb can't say. */
export async function folderHead(bb: BbPluginApi, environmentId: string): Promise<string | null> {
  const read = await callGit(bb, "workspaceStatus", { environmentId }, statusOutput).catch(() => null);
  return read?.outcome === "available" ? read.workspace?.checkout?.headSha ?? null : null;
}

/** Whether the folder's repo has `branch` locally; null when bb can't say. */
export async function folderHasBranch(bb: BbPluginApi, environmentId: string, branch: string): Promise<boolean | null> {
  const read = await callGit(bb, "branches", { environmentId, limit: 1, selectedBranch: branch }, branchesOutput).catch(() => null);
  return read?.selectedBranch ? read.selectedBranch.kind === "local" : null;
}

/** How many local branches are checked for one at a detached HEAD, and how many at once. */
const AT_HEAD_LIMIT = 100;
const AT_HEAD_BATCH = 10;

/** The branch at a detached HEAD: null for none; `truncated`, bb listed only some branches, so one may have been missed. */
export interface AtHead { branch: string | null; truncated: boolean }
/**
 * Each folder's branch at HEAD, by its environment and head commit, so a new commit at HEAD reads it again: one found
 * is checked again with one read, as a bookmark can move off HEAD; none found is kept for a minute, as one can be made.
 */
const atHeads = new Map<string, AtHead & { at: number }>();
const NO_BRANCH_MS = 60_000;
const AT_HEADS_KEPT = 200;

/**
 * The branch at a detached HEAD, as `git branch --points-at HEAD` names it: in colocated jj, the bookmark at `@-`.
 * `prefer`, as the review's own, is tried first; then the rest, one that isn't the default branch first, stopping at
 * the first. Kept per folder and head commit. Null for none, or when bb can't say.
 */
export async function branchAtHead(bb: BbPluginApi, env: Pick<Environment, "id" | "defaultBranch">, prefer?: string | null): Promise<AtHead> {
  const at = (since: { ahead: number; behind: number } | null) => since?.ahead === 0 && since.behind === 0;
  if (prefer && prefer !== DETACHED && at(await commitsSince(bb, env.id, prefer))) return { branch: prefer, truncated: false };
  const head = await folderHead(bb, env.id);
  const key = head ? `${env.id}:${head}` : null;
  const kept = key ? atHeads.get(key) : undefined;
  if (kept?.branch ? at(await commitsSince(bb, env.id, kept.branch)) : kept && Date.now() - kept.at < NO_BRANCH_MS) return { branch: kept!.branch, truncated: kept!.truncated };
  const found = await (async (): Promise<AtHead> => {
    const listed = await callGit(bb, "branches", { environmentId: env.id, limit: AT_HEAD_LIMIT }, branchListOutput).catch(() => null);
    const names = [...listed?.branches ?? []].filter((name) => name !== prefer).sort((a, b) => Number(a === env.defaultBranch) - Number(b === env.defaultBranch));
    for (let i = 0; i < names.length; i += AT_HEAD_BATCH) {
      const batch = names.slice(i, i + AT_HEAD_BATCH);
      const read = await Promise.all(batch.map((name) => commitsSince(bb, env.id, name)));
      const match = batch.find((_, n) => at(read[n]!));
      if (match) return { branch: match, truncated: false };
    }
    return { branch: null, truncated: !!listed?.branchesTruncated };
  })();
  if (key) {
    atHeads.delete(key);
    atHeads.set(key, { ...found, at: Date.now() });
    if (atHeads.size > AT_HEADS_KEPT) atHeads.delete(atHeads.keys().next().value!);
  }
  return found;
}

type Run = typeof runGh;
/** An open PR of a repo, as `gh pr list` gives it. */
interface OpenPr { number: number; url: string; headRefName: string; baseRefName: string; isCrossRepository?: boolean }
/** How long a repo's open PRs are reused; a failed read, so gh isn't run on every read, for a minute. */
const OPEN_PRS_MS = 3 * 60_000;
const FAILED_MS = 60_000;
/** Open PRs read per repo: the newest. */
const OPEN_PRS_LIMIT = 50;
const openPrsCache = new WeakMap<Run, Map<string, { at: number; ms: number; value: Promise<OpenPr[] | null> }>>();

/** `read` once per `key` for a few minutes, by gh runner; a null answer, a failure, for a minute. */
function cached(gh: Run, key: string, read: () => Promise<OpenPr[] | null>): Promise<OpenPr[] | null> {
  let entries = openPrsCache.get(gh);
  if (!entries) openPrsCache.set(gh, entries = new Map());
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at < hit.ms) return hit.value;
  const entry = { at: Date.now(), ms: OPEN_PRS_MS, value: Promise.resolve<OpenPr[] | null>(null) };
  entry.value = read().catch(() => null).then((answer) => { if (answer === null) entry.ms = FAILED_MS; return answer; });
  entries.set(key, entry);
  return entry.value;
}

/** The repo's open PRs, from its own branches, not forks; null when gh can't say. */
export function openPrs(gh: Run, repo: string): Promise<OpenPr[] | null> {
  return cached(gh, `prs:${repo.toLowerCase()}`, async () => {
    const r = await gh(["pr", "list", "--repo", repo, "--state", "open", "--limit", String(OPEN_PRS_LIMIT), "--json", "number,url,headRefName,baseRefName,isCrossRepository"]);
    if (r.code !== 0) return null;
    const prs = JSON.parse(r.stdout) as OpenPr[];
    return Array.isArray(prs) ? prs.filter((pr) => !pr.isCrossRepository && pr.headRefName) : null;
  });
}

/** The open PR from `branch`, by its name on GitHub, as a detached folder finds it: "absent" for none, null when gh can't say. */
async function headPr(gh: Run | undefined, repo: string, branch: string | null): Promise<FolderPr | "absent" | null> {
  if (!branch) return "absent";
  const prs = gh ? await openPrs(gh, repo) : null;
  if (!prs) return null;
  const pr = prs.find((open) => open.headRefName === branch);
  return pr ? { baseRefName: pr.baseRefName, number: pr.number, url: pr.url, headRefName: pr.headRefName, state: "OPEN" } : "absent";
}

/** BB answered that the thing asked for doesn’t exist: not that it couldn’t say. */
export const isNotFound = (error: unknown) => (error as { status?: number } | null)?.status === 404 || String(error).includes("HTTP 404");
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The folder's branch's PR, as bb's GitHub PR status plugin says it: "absent" for none, null when it can't say. */
export async function branchPr(bb: BbPluginApi, environmentId: string): Promise<FolderPr | "absent" | null> {
  const prs = await bb.sdk.plugins.callRpc({ pluginId: "bb--github-pr-status", method: "pullRequests", input: { keys: [environmentId] }, outputSchema: pullRequestsOutput }).catch(() => null);
  const pr = prs?.[environmentId];
  if (pr?.outcome === "available" && pr.pullRequest?.baseRefName) return pr.pullRequest;
  return pr?.outcome === "absent" ? "absent" : null;
}

/**
 * How many commits the folder's head has since it left `ref` (ahead), and `ref` since the head left it (behind); null
 * when bb can't say, as for a ref the folder hasn't, which bb answers with no merge base (`baseRef` null).
 */
export async function commitsSince(bb: BbPluginApi, environmentId: string, ref: string): Promise<{ ahead: number; behind: number } | null> {
  const status = await callGit(bb, "workspaceStatus", { environmentId, mergeBaseBranch: ref }, aheadOutput).catch(() => null);
  const mergeBase = status?.outcome === "available" ? status.workspace?.mergeBase : null;
  return mergeBase && mergeBase.baseRef !== null ? { ahead: mergeBase.aheadCount, behind: mergeBase.behindCount ?? 0 } : null;
}

/** Whether the folder has `ref`: false when bb says it has no merge base with it (`baseRef` null), null when bb can't say. */
async function refThere(bb: BbPluginApi, environmentId: string, ref: string): Promise<boolean | null> {
  const status = await callGit(bb, "workspaceStatus", { environmentId, mergeBaseBranch: ref }, aheadOutput).catch(() => null);
  const mergeBase = status?.outcome === "available" ? status.workspace?.mergeBase : null;
  return mergeBase ? mergeBase.baseRef !== null : null;
}

/** A base a folder's diff may be against, with commitsSince's counts. */
export type BaseCandidate = { ref: string; ahead: number; behind: number };
/** Where a folder's base came from: its branch's PR, the base you chose, or the automatic one. */
export type BaseFrom = "pr" | "chosen" | "automatic";

/** The stacked parents counted, by folder, head commit and the PR list read: a new head or list counts again. */
const stackCounts = new Map<string, Promise<BaseCandidate[]>>();
const STACK_COUNTS_KEPT = 200;

/**
 * The heads of the repo's open PRs that the folder's head is built on, on origin, with commitsSince's counts: a stacked
 * branch's parent. Not one with no commits of the folder's since, nor `own`, any copy of the folder's own branch. The
 * PR list is reused for a few minutes; the counts, while the folder's head and that list stay. None without gh or a repo.
 */
async function stackedParents(bb: BbPluginApi, envId: string, repo: string | null | undefined, gh: Run | undefined, own: ReadonlySet<string>): Promise<BaseCandidate[]> {
  if (!repo || !gh) return [];
  const [prs, head] = await Promise.all([openPrs(gh, repo), folderHead(bb, envId)]);
  if (!prs?.length) return [];
  const refs = [...new Set(prs.map((pr) => `origin/${pr.headRefName}`))].filter((ref) => !own.has(ref));
  const count = async () => {
    const read = await Promise.all(refs.map(async (ref) => {
      const since = await commitsSince(bb, envId, ref);
      return since && since.behind === 0 && since.ahead > 0 ? { ref, ...since } : null;
    }));
    return read.filter((candidate): candidate is BaseCandidate => !!candidate);
  };
  // Without the head, it can't be told whether the counts still hold: counted again.
  if (!head) return count();
  const key = JSON.stringify([envId, head, refs]);
  let counted = stackCounts.get(key);
  if (!counted) {
    stackCounts.set(key, counted = count());
    if (stackCounts.size > STACK_COUNTS_KEPT) stackCounts.delete(stackCounts.keys().next().value!);
  }
  return counted;
}

/**
 * The bases a folder's diff may be against when it has no PR and no base you chose, the one the branch left last first:
 * bb's for the folder and their copies on origin, then the repo's open PRs' heads the folder is built on, fewest
 * commits since first, then the fewest the base has since, the first named winning a tie. Those bb can't read, as a ref
 * the folder hasn't, are left out. Never the folder's own branch (`exclude`), nor its copy on origin, which would show
 * nothing; but on its default branch, its copy on origin, which shows what isn't pushed yet.
 */
export async function baseCandidates(bb: BbPluginApi, env: Pick<Environment, "id" | "mergeBaseBranch" | "baseBranch" | "defaultBranch">, options: { exclude?: Array<string | null | undefined>; repo?: string | null; gh?: Run } = {}): Promise<BaseCandidate[]> {
  const own = new Set(options.exclude?.filter((ref): ref is string => !!ref).flatMap((ref) => ref === env.defaultBranch ? [ref] : [ref, `origin/${ref}`]));
  const named = [env.mergeBaseBranch, env.baseBranch, env.defaultBranch].filter((ref): ref is string => !!ref);
  const refs = [...new Set(named.flatMap((ref) => ref.startsWith("origin/") ? [ref] : [ref, `origin/${ref}`]))].filter((ref) => !own.has(ref));
  const [read, stacked] = await Promise.all([
    Promise.all(refs.map(async (ref) => {
      const since = await commitsSince(bb, env.id, ref);
      return since && { ref, ...since };
    })),
    stackedParents(bb, env.id, options.repo, options.gh, new Set([...own, ...refs])),
  ]);
  // A stable sort: a tie keeps the order above.
  return [...read.filter((candidate): candidate is BaseCandidate => !!candidate), ...stacked].sort((a, b) => a.ahead - b.ahead || a.behind - b.behind);
}

const isSha = (ref: string) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(ref);

/** What a folder's diff is against: `base` read, `named` as the review keeps it, where it came from, and why it isn't `named`. */
type FoundBase = { base: string; named: string; from: BaseFrom; pr?: FolderPr; notice?: string };

/**
 * What a folder's diff is against, in the order above, or why that's unknown, and the branch's PR when it has one. A
 * folder with no GitHub repo has no PR; a detached one (`detached`) has the open PR from the branch at its HEAD, by
 * name, if any. When bb can't say whether the branch has one, the base you chose, else the last read's (`stored`),
 * stays, so the diff doesn't jump to another base and back; so does `stored` when bb can read none of the bases. A
 * base you chose, or the last read's, that's gone from the folder gives way to `lastSha`, where the branch left it at
 * the last read, while the folder's head still has it; a chosen one, else to the automatic base; either says so.
 */
export async function featureBase(bb: BbPluginApi, env: Environment, repo: string | null, options: { stored?: string; chosen?: string; exclude?: Array<string | null | undefined>; lastSha?: string; gh?: Run; detached?: { branch: string | null } } = {}): Promise<FoundBase | { message: string }> {
  const { stored, chosen, lastSha, gh } = options;
  // Gone only when bb says so: a folder bb can't read now keeps its base.
  const there = async (ref: string) => await refThere(bb, env.id, ref) !== false;
  /** `name`, gone, read at `lastSha` while the head has it; null otherwise. */
  const atLast = async (name: string, from: BaseFrom): Promise<FoundBase | null> => {
    const since = lastSha && !isSha(name) ? await commitsSince(bb, env.id, lastSha) : null;
    if (!since || since.behind !== 0) return null;
    return { base: lastSha!, named: name, from, notice: `${name} is gone from the folder, merged or deleted, so the diff is against ${lastSha!.slice(0, 7)}, where the branch left it when the review last read it. Choose another base with \`bb review --base <ref>\` or Diff options’ Base.` };
  };
  /** `kept`, or what's read for it once it's gone. */
  // A commit asked for, as a PR's head for Not pushed yet, is read as it is: never swapped for another base.
  const keep = async (kept: string, from: BaseFrom): Promise<FoundBase | null> => isSha(kept) || await there(kept) ? { base: kept, named: kept, from } : atLast(kept, from);
  if (repo) {
    // gh not answering is no PR known, as PR Status's is: the stored base stays.
    const pr = options.detached ? await headPr(gh, repo, options.detached.branch) : await branchPr(bb, env.id);
    if (pr && pr !== "absent") return { base: pr.baseRefName, named: pr.baseRefName, from: "pr", pr };
    if (!pr) {
      const kept = chosen ?? stored;
      if (!kept) return { message: "Couldn’t check whether this branch has a PR, so its base isn’t known yet. Try again in a moment." };
      return await keep(kept, chosen ? "chosen" : "automatic") ?? { base: kept, named: kept, from: chosen ? "chosen" : "automatic" };
    }
  }
  let notice: string | undefined;
  let gone: string | undefined;
  if (chosen) {
    const kept = await keep(chosen, "chosen");
    if (kept) return kept;
    gone = chosen;
    notice = `The base you chose, ${chosen}, is gone from the folder, so the diff is against the automatic base.`;
  } else if (stored && !isSha(stored) && !await there(stored)) {
    // The automatic base the last read used is gone, as a parent branch squash-merged and deleted: not its parent's commits.
    const kept = await atLast(stored, "automatic");
    if (kept) return kept;
    gone = stored;
  }
  const [closest] = await baseCandidates(bb, env, { exclude: [env.branchName, ...options.exclude ?? []], repo, gh });
  // bb can't read any of them now: the last read's base stays, else bb's own, the first named.
  const base = closest?.ref ?? ([stored, env.mergeBaseBranch, env.baseBranch, env.defaultBranch].find((ref) => ref && ref !== gone) || undefined);
  return base ? { base, named: base, from: "automatic", ...notice ? { notice } : {} } : { message: "Couldn’t find a base branch to compare this folder with. Choose one in Diff options’ Base, then try again." };
}

/** A binary file's diff as a PR's shows it: its headers and one line, without git's encoded contents. */
function binaryStub(file: ChangedFile, patch: string): string {
  const at = patch.indexOf("\nGIT binary patch");
  if (at < 0) return patch;
  const old = file.changeKind === "added" ? "/dev/null" : `a/${file.previousPath ?? file.path}`;
  const next = file.changeKind === "deleted" ? "/dev/null" : `b/${file.path}`;
  return `${patch.slice(0, at)}\nBinary files ${old} and ${next} differ\n`;
}

type Opened = FoundBase & { env: Environment; offline: () => FolderUnread };
/**
 * A folder to read: `baseRef` the last read's base and `mergeBaseRef` where the branch left it, `chosenBase` one it
 * must be against unless the branch has a PR; `detached`, a folder read at its detached HEAD, keyed by `branch`.
 */
type FolderToRead = Pick<FeatureReview, "environmentId" | "machine" | "repo" | "detached"> & { baseRef?: string; mergeBaseRef?: string; chosenBase?: string; branch?: string; workBranch?: string; remoteBranch?: string; pushedAs?: string };

/**
 * The copies of a folder's own branch that are never its base: its name, a fresh thread's worktree's own, and its
 * names on GitHub, so its copy on origin isn't taken for a stacked parent. (Its upstream isn't read: bb's Git plugin
 * takes no `@{upstream}`.)
 */
export const ownBranches = (feature: Pick<FolderToRead, "branch" | "workBranch" | "remoteBranch" | "pushedAs">) =>
  [feature.branch, feature.workBranch, feature.remoteBranch, feature.pushedAs].filter((ref): ref is string => !!ref && ref !== DETACHED);

/**
 * The folder, ready to read: ready on a connected machine, on the review's `branch` when one's given, and its base;
 * else why it can't be read.
 */
async function openFolder(bb: BbPluginApi, feature: FolderToRead, gh?: Run): Promise<Opened | FolderUnread> {
  let env: Environment;
  try {
    env = await bb.sdk.environments.get({ environmentId: feature.environmentId });
  } catch (error) {
    if (isNotFound(error)) return { outcome: "gone", message: "BB removed this folder, so its changes can’t be read." };
    return { outcome: "unavailable", message: `Couldn’t read the folder’s changes: ${errorText(error)}` };
  }
  if (env.status === "destroyed") return { outcome: "gone", message: "BB removed this folder, so its changes can’t be read." };
  if (env.status === "error") return { outcome: "unavailable", message: "BB couldn’t set up this folder, so its changes can’t be read." };
  if (env.status !== "ready") return { outcome: "unavailable", message: "The folder is still being set up. Try again in a moment." };
  const machine = await machineStatus(bb, env.hostId);
  const offline = (): FolderUnread => ({ outcome: "offline", message: `${machine?.name ?? feature.machine} is offline. Wake it to see the folder’s latest changes.` });
  if (machine && !machine.connected) return offline();
  // Another branch's changes aren't this review's; a fresh thread's worktree is on a branch of its own, made from it.
  // On a detached HEAD, as jj's always is, the review reads the folder while the branch at HEAD is its own, or, as jj
  // moves HEAD with each change, while none is and it's a detached folder's review; another branch's isn't its.
  const branch = feature.workBranch ?? feature.branch;
  let detached = false;
  let on = env.branchName;
  if (env.branchName === null && branch !== undefined && !feature.workBranch) {
    on = (await branchAtHead(bb, env, branch)).branch;
    detached = on === branch || on === null && (!!feature.detached || branch === DETACHED);
  }
  if (branch !== undefined && !detached && env.branchName !== branch) {
    return { outcome: "paused", branch: on, message: `The folder is on ${on ?? "no branch"}, not ${branch === DETACHED ? "its detached HEAD" : branch}.` };
  }
  // A fresh thread's worktree was made from the review's branch, which is never its base.
  const found = await featureBase(bb, env, feature.repo, {
    stored: feature.baseRef, chosen: feature.chosenBase, lastSha: feature.mergeBaseRef, gh, exclude: ownBranches(feature),
    ...detached ? { detached: { branch: feature.branch && feature.branch !== DETACHED ? feature.branch : null } } : {},
  });
  if ("message" in found) return { outcome: "unavailable", message: found.message };
  return { env, ...found, offline };
}

/**
 * Each changed file's revision in the folder now, against its real base, hidden files' too, without reading a diff:
 * what a review compares with the revisions it keeps to say whether the folder changed. With the branch's PR.
 */
export async function readFeatureRevisions(bb: BbPluginApi, feature: FolderToRead, gh?: Run): Promise<{ outcome: "available"; revisions: Record<string, string>; base: string; pr?: FolderPr } | FolderUnread> {
  const opened = await openFolder(bb, feature, gh);
  if ("outcome" in opened) return opened;
  const { env, base, named, pr } = opened;
  try {
    const listed = await callGit(bb, "files", { environmentId: env.id, target: { type: "all", mergeBaseBranch: base }, ignoreWhitespace: false }, filesOutput);
    if (listed.outcome !== "available") return unreadable(listed);
    return { outcome: "available", revisions: Object.fromEntries(listed.files.map((file) => [file.path, file.revision])), base: named, ...pr ? { pr } : {} };
  } catch (error) {
    if ((await machineStatus(bb, env.hostId))?.connected === false) return opened.offline();
    return { outcome: "unavailable", message: `Couldn’t read the folder’s changes: ${errorText(error)}` };
  }
}

/** Why the Git plugin couldn't read the folder. */
const unreadable = (result: z.infer<typeof notGit> | z.infer<typeof failure>): FolderUnread => result.outcome === "not_applicable"
  ? { outcome: "unavailable", message: "This folder isn’t a git repository, so it has no changes to review." }
  : result.failure.code === "path_not_found" || result.failure.code === "unknown_environment"
    ? { outcome: "gone", message: "The folder is no longer on its machine, so its changes can’t be read." }
    : { outcome: "unavailable", message: `Couldn’t read the folder’s changes: ${result.failure.message}` };

/**
 * The folder's diff against its real base, with `include` the hidden files the reviewer chose to see,
 * `feature.baseRef` the base the last read used, if any, `feature.chosenBase` the one you chose, and `feature.branch` the branch it must be on, if any. A
 * machine that's asleep, a folder bb removed or on another branch, and any read that fails come back as an outcome with
 * the message the review shows. `gh` finds a stacked branch's parent among the repo's open PRs, and a detached folder's PR.
 */
export async function readFeatureDiff(bb: BbPluginApi, feature: FolderToRead, include: readonly string[] = [], gh?: Run): Promise<FeatureDiff> {
  const opened = await openFolder(bb, feature, gh);
  if ("outcome" in opened) return opened;
  const { env, base, named, from, notice: baseNotice, pr, offline } = opened;

  try {
    const listed = await callGit(bb, "files", { environmentId: env.id, target: { type: "all", mergeBaseBranch: base }, ignoreWhitespace: false }, filesOutput);
    if (listed.outcome !== "available") return unreadable(listed);
    const { mergeBaseRef } = listed;
    // File reads and stored diffs take it as a fixed commit, never a name that moves.
    if (!mergeBaseRef || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(mergeBaseRef)) return { outcome: "unavailable", message: `Couldn’t find where this folder’s branch left ${named}.` };

    const baseCommits = (await commitsSince(bb, env.id, mergeBaseRef))?.ahead ?? null;
    const hidden: HiddenFile[] = [];
    const flagged: string[] = [];
    const shown: ChangedFile[] = [];
    for (const file of listed.files) {
      const secret = isSecretPath(file.path);
      const reason: HiddenFile["reason"] | null = secret && file.origin === "untracked" ? "secret"
        : file.binary ? "binary" : file.loadMode === "too_large" ? "large" : null;
      if (secret && file.origin === "tracked") flagged.push(file.path);
      if (reason && !include.includes(file.path)) hidden.push({ path: file.path, reason });
      else shown.push(file);
    }

    // Read at the merge base's commit, not the branch name, so every file's diff starts where the list did.
    const patches = new Map(listed.initialPatches.map((p) => [p.path, p]));
    const target = { type: "all", mergeBaseBranch: mergeBaseRef };
    const wanted = shown.filter((file) => !patches.has(file.path));
    for (let i = 0; i < wanted.length; i += PATCH_BATCH) {
      const batch = wanted.slice(i, i + PATCH_BATCH).map((file) => ({ file, key: JSON.stringify([env.id, target, false, file.path, file.revision]) }));
      const read = await callGit(bb, "patches", { keys: batch.map((b) => b.key) }, patchesOutput);
      for (const { file, key } of batch) {
        const result = read[key];
        if (!result) return { outcome: "unavailable", message: `Couldn’t read the folder’s changes: BB sent no diff for ${file.path}.` };
        if (result.outcome !== "available") return unreadable(result);
        patches.set(file.path, result.patch);
      }
    }

    const parts: string[] = [];
    const revisions: Record<string, string> = {};
    let bytes = 0;
    for (const file of shown) {
      const read = patches.get(file.path)!;
      const text = file.binary ? binaryStub(file, read.patch) : read.patch;
      // A cut diff would end mid-hunk.
      if (read.truncated && !file.binary || bytes + text.length > MAX_PATCH_BYTES) {
        hidden.push({ path: file.path, reason: "large" });
        continue;
      }
      // No diff means it's no longer changed: reverted between the list and the read. It isn't in the review.
      if (!text) continue;
      revisions[file.path] = file.revision;
      bytes += text.length;
      parts.push(text.endsWith("\n") ? text : `${text}\n`);
    }
    // In the list's order, wherever a file was found too large.
    const order = new Map(listed.files.map((file, i) => [file.path, i]));
    hidden.sort((a, b) => order.get(a.path)! - order.get(b.path)!);
    for (const { path } of hidden) revisions[path] = listed.files[order.get(path)!]!.revision;
    return {
      outcome: "available",
      patch: ensureGitHeaders(parts.join("")),
      revisions: Object.fromEntries([...order.keys()].filter((path) => path in revisions).map((path) => [path, revisions[path]!])),
      hidden,
      flagged,
      base: named,
      mergeBaseRef,
      baseFrom: from,
      baseNotice: baseNotice ?? null,
      baseCommits,
      baseUsed: base !== named ? base : null,
      notice: listed.truncated ? `This folder has more changed files than BB lists at once, so the review has the first ${listed.files.length}.` : null,
      ...pr ? { pr } : {},
    };
  } catch (error) {
    // The Git plugin can't reach a machine that went to sleep since it was last seen.
    if ((await machineStatus(bb, env.hostId))?.connected === false) return offline();
    return { outcome: "unavailable", message: `Couldn’t read the folder’s changes: ${errorText(error)}` };
  }
}

/** `path`, then each folder above it, outermost first: d/e/x is d, d/e, d/e/x. */
export const pathAndFolders = (path: string) => path.split("/").map((_, at, parts) => parts.slice(0, at + 1).join("/"));

/**
 * The changed link `path` goes through in the folder now, as its diff against the review's base shows it: `path`
 * itself, or the outermost folder above it, that the diff makes a link (new mode 120000), with where it points ("" when
 * BB didn't show it); null for none. A list BB cut short can't say, so that's an error, as is any read that fails.
 */
export async function changedLinkNow(bb: BbPluginApi, feature: Pick<FeatureReview, "environmentId" | "mergeBaseRef">, path: string): Promise<{ link: { path: string; target: string } | null } | { error: string }> {
  if (!feature.mergeBaseRef) return { error: "the review hasn’t read its folder yet." };
  const target = { type: "all", mergeBaseBranch: feature.mergeBaseRef };
  try {
    const listed = await callGit(bb, "files", { environmentId: feature.environmentId, target, ignoreWhitespace: false }, filesOutput);
    if (listed.outcome !== "available") return { error: unreadable(listed).message };
    if (listed.truncated) return { error: "BB lists only part of the folder’s changes, so it can’t tell whether this path goes through a link." };
    // A revision is oldMode:oldBlob:newMode:newBlob. Paths compare in any case, as a Mac's folders do.
    const links = new Map(listed.files.filter((changed) => changed.revision.split(":")[2] === "120000").map((changed) => [changed.path.toLowerCase(), changed]));
    const file = pathAndFolders(path).map((at) => links.get(at.toLowerCase())).find((found) => found);
    if (!file) return { link: null };
    let patch = listed.initialPatches.find((initial) => initial.path === file.path)?.patch;
    if (patch === undefined) {
      const key = JSON.stringify([feature.environmentId, target, false, file.path, file.revision]);
      const read = (await callGit(bb, "patches", { keys: [key] }, patchesOutput))[key];
      if (read?.outcome !== "available") return { error: `BB sent no diff for ${file.path}.` };
      patch = read.patch.patch;
    }
    return { link: { path: file.path, target: symlinkTarget(patch) ?? "" } };
  } catch (error) {
    return { error: errorText(error) };
  }
}
