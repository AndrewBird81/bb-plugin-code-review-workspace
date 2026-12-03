// The loop with the thread that writes the code (notes/design/E7-plan.md Part 2 §4). Send and Send now take your
// comments to the review's main thread, after its turn if it's busy, each with an id it reports on, and keep the diff
// they went at as that Send's snapshot. Someone else's PR, a main thread that's archived or deleted, and a folder bb
// removed warn first; the same call with your choice sends: anyway, after unarchiving the thread, or to a fresh one.
// The review agent's send_now does what Send now does when the reviewer asks, and "You do it" puts its exact patch on
// that comment's Send, for the main thread to apply as written: the folder keeps one writer.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isLocal, sameLocation, type CommentLocation, type DraftComment } from "./draft";
import { newCommentIds, type MainThread, type ReviewLifecycle, type ReviewMeta, type SendEntry, type SnapshotFiles } from "./store";
import type { AsyncStore } from "./store-queue";
import { assistantReview, mergedAway } from "./draft-comments";
import { requireReviewRevision, reviewRevision } from "./review-revision";
import { isMissingThread } from "./thread-errors";
import { branchLine, checkedOutBranchLine, commentText, fenced, fixMessage, fixerTitle, implementationExecution, onMachine, type ExecutionChoice, GUARD, GUARD_BUT_PUSH, header, isOwnChange, onlyLocal, placed, theirPr, where, type Placed } from "./fix-handoff";
import { detachedState, homeShort, mainThreadState } from "./feature-review";
import { diffFilesHead } from "./env-diff";
import { pruneDiffs } from "./feedback-view";
import { machineStatus } from "./machines";
import { settleProject } from "./review-places";
import { localSendKey, sendKey } from "../lib/send-baseline";
import { NOT_PUSHED } from "../lib/push";
import { inlineCode, untrusted } from "./untrusted";
import { isFixer, usesFixer } from "../lib/fixer";
import { failed, type EventListeners, type RpcHandlers, type ServeDeps } from "./server-modules";
import { ONLY_WITH_THESE_TOOLS } from "./review-agent-tools";
import { draftsOut, settleFixes } from "./fix-tally";
import { commentsOut, reported } from "../lib/fixes";
import { fixerBranchLine, fixerBrief, fixerFailed, fixerPlace, forkFixer, githubItems, itemText, UNTRUSTED_NOTE, type FixerPlace } from "./own-pr";

/** The thread a review's Sends go to, as the review shows it, and the machine it works on when that's known. */
export interface MainThreadLink { threadId: string; title: string | null; state: "open" | "archived" | "gone"; machine?: string | null }

/**
 * What a Send that warned offers: send it anyway, unarchive its main thread and send, send to a fresh thread, or, on a
 * PR, fork the thread that wrote it.
 */
export type Offer = "anyway" | "unarchive" | "fresh" | "fork";
/**
 * A Send that didn't go: why, and what the same call with `force`, and with `thread` for unarchive, fresh or fork,
 * does; with fresh offered, where that thread starts, and with fork, the thread it forks.
 */
export interface Warned { ok: false; warning: string; offers: Offer[]; freshWhere?: string; forkFrom?: string; choice?: FixerChoice }
/**
 * On a PR, a Send's choice of where it goes, which the page shows as a choice, not a warning: why the main thread can't
 * take it (archived, deleted, none, its folder gone), that thread's title, the fresh thread's machine, the folder gone,
 * and what else the Send said first, as that it's someone else's PR.
 */
export interface FixerChoice { why: "archived" | "deleted" | "none" | "folder-gone"; thread: string | null; machine: string | null; folder?: string; note?: string }
/** Your choices for a Send: past the warning (`force`), and where it goes when its main thread can't take it (`thread`). */
export interface Choices { force?: boolean; thread?: "unarchive" | "fresh" | "fork" }
/** Past the Choices a page offers: always a fresh thread, as Fix in a new thread starts; who links it; and on what it runs. */
interface Starting { startNew?: boolean; setBy?: MainThread["setBy"]; choice?: ExecutionChoice }
/** What you add to a Send: your own message, and whether the draft's summary goes too. */
export interface SendExtras { message?: string; includeSummary?: boolean }
/** A Send that went: where, whether it waits for the thread's turn to end, its number and the ids of its comments. */
export interface Sent { ok: true; delivery: "sent" | "queued"; threadId: string; title: string | null; sendN: number; ids: string[]; skipped?: number; keptLocal?: number }


interface Deps { bb: BbPluginApi; store: AsyncStore; changed(targetKey: string): void; submitReview?: { submitting(targetKey: string): boolean; sendStarted(targetKey: string): void; sendEnded(targetKey: string): void } }

/** The last line of every Send: how the thread says what it did with each comment. */
const REPORT = "Report each with `bb review report <id> done|declined --note \"…\"`; run `bb review ready` when finished.";
/** What a Send says unless you let the thread push (Let it push when done). */
const NO_PUSH = "Don't push until I say.";
const APPROVED = "Approved";

type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
const threadTitle = (thread: Pick<Thread, "title" | "titleFallback">) => thread.title ?? thread.titleFallback ?? null;
const error = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);

/**
 * The id of the thread a review's Sends go to: its main thread, only (opening a review isn't linking it; a review whose
 * Sends went to the thread bb review ran in was given it at start, adoptSourceThreads). Never one of this plugin's own agents.
 */
async function recipientOf(tx: AsyncStore, review: ReviewMeta): Promise<string | null> {
  const threadId = review.mainThread?.threadId;
  return !threadId || await assistantReview(tx, threadId) || await tx.generationOf(threadId) ? null : threadId;
}

/** The recipient as BB has it now: open, archived, or gone (deleted, or unknown to BB). Any other failure throws. */
async function readRecipient(bb: BbPluginApi, threadId: string): Promise<{ thread: Thread | null; state: MainThreadLink["state"] }> {
  const thread = await bb.sdk.threads.get({ threadId }).catch((failure) => {
    if (isMissingThread(failure)) return null;
    throw new Error(`Couldn’t read the main thread from BB: ${error(failure)}. Try again in a moment.`);
  });
  if (!thread || thread.deletedAt) return { thread: null, state: "gone" };
  return { thread, state: thread.archivedAt ? "archived" : "open" };
}

/**
 * Whether a Send goes to the main thread in the folder that joined the PR's review: your own thread, there, so someone
 * else's PR doesn't ask first, though their code still reads as theirs.
 */
export const toJoinedFolder = (review: ReviewMeta) => !!review.feature?.joinedAt && !review.feature.folderGone && review.mainThread?.environmentId === review.feature.environmentId;

/** A folder's review whose main thread worked in the folder bb removed: the next Send starts a fresh thread from its branch. */
const folderGone = (review: ReviewMeta) => !!review.feature?.folderGone && (!review.mainThread || review.mainThread.environmentId === review.feature.environmentId);

/** Where a fresh thread for the review starts, as a warning says it; in a new worktree, `from` the branch it's made from. */
interface Fresh { environment: Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"]; said: string; from?: string }

/**
 * Where a fresh thread for the review starts: in its folder; with the folder removed, always in a new worktree made from
 * the branch the review reads, which has the work committed there; else in its project.
 */
export function freshPlace(review: ReviewMeta): Fresh {
  const feature = review.feature;
  if (feature?.folderGone) {
    const from = feature.workBranch ?? feature.branch;
    return { environment: { type: "host", hostId: feature.hostId, workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: from } } }, said: `in a new worktree from ${from}`, from };
  }
  if (feature) return { environment: { type: "reuse", environmentId: feature.environmentId }, said: `in ${homeShort(feature.path)}` };
  return { environment: { type: "project-default" }, said: "in the review’s project" };
}

/**
 * Note where the review's fresh main thread works once BB says: its folder, if that wasn't known when it started; and
 * when it took over from a folder bb removed, the review reads that new worktree from then on, on its own branch,
 * keeping its key, and `branch`, which it pushes to. A worktree still being made is tried again at the next read.
 */
async function settleFolder(deps: Deps, targetKey: string, thread: Pick<Thread, "id" | "environmentId">) {
  const { bb, store } = deps;
  if (!thread.environmentId) return;
  const review = await store.getReview(targetKey);
  const main = review?.mainThread;
  if (!review || main?.threadId !== thread.id) return;
  const rehome = !!review.feature?.folderGone && main.origin === "fresh" && thread.environmentId !== review.feature.environmentId;
  // A thread the review started in a new worktree, not its folder, has a branch of its own, which outlives the worktree.
  const branchToNote = !main.branch && main.origin !== "adopted" && thread.environmentId !== review.feature?.environmentId;
  if (main.environmentId !== null && !rehome && !branchToNote) return;
  const env = rehome || branchToNote ? await (async () => bb.sdk.environments.get({ environmentId: thread.environmentId! }))().catch(() => null) : null;
  const folder = env?.path && env.branchName ? { env, path: env.path, branch: env.branchName, machine: (await machineStatus(bb, env.hostId))?.name } : null;
  const changed = await store.exclusive(async (tx) => {
    const now = await tx.getReview(targetKey);
    if (now?.mainThread?.threadId !== thread.id) return false;
    const state: ReviewLifecycle = {};
    if (now.mainThread.environmentId === null) state.mainThread = { ...now.mainThread, environmentId: thread.environmentId };
    if (branchToNote && env?.branchName && env.workspaceProvisionType === "managed-worktree" && !now.mainThread.branch) state.mainThread = { ...state.mainThread ?? now.mainThread, branch: env.branchName };
    if (folder && now.feature?.folderGone) state.feature = {
      ...now.feature, environmentId: folder.env.id, hostId: folder.env.hostId, machine: folder.machine ?? now.feature.machine, path: folder.path,
      workBranch: folder.branch, folderGone: false, pausedOn: null, changedFiles: null,
    };
    if (!state.mainThread && !state.feature) return false;
    await tx.setLifecycle(targetKey, state);
    return true;
  });
  if (changed) deps.changed(targetKey);
}

/** Whether the review's main thread may have a folder still to note, which `thread`, read from BB, may say. */
const unsettled = (review: ReviewMeta, thread: Thread | null) => !!thread?.environmentId && review.mainThread?.threadId === thread.id
  && (review.mainThread.environmentId === null || !!review.feature?.folderGone && review.mainThread.origin === "fresh"
    || !review.mainThread.branch && review.mainThread.origin !== "adopted" && thread.environmentId !== review.feature?.environmentId);

/** The review's main thread as its page shows it, with its machine; null without one. */
export async function mainThreadLink(deps: Deps, targetKey: string): Promise<MainThreadLink | null> {
  const { bb, store } = deps;
  const found = await store.exclusive(async (tx) => {
    const review = await tx.getReview(targetKey);
    return review ? { review, threadId: await recipientOf(tx, review) } : null;
  });
  if (!found?.threadId) return null;
  const { threadId } = found;
  let { review } = found;
  const { thread, state } = await readRecipient(bb, threadId);
  if (unsettled(review, thread)) {
    await settleFolder(deps, targetKey, thread!);
    review = (await store.getReview(targetKey)) ?? review;
  }
  const inFolder = !!review.feature && review.mainThread?.environmentId === review.feature.environmentId;
  const machine = inFolder ? review.feature!.machine : thread?.environmentId
    ? (await machineStatus(bb, (await bb.sdk.environments.get({ environmentId: thread.environmentId }).catch(() => null))?.hostId))?.name ?? null
    : null;
  return { threadId, title: thread ? threadTitle(thread) : null, state, machine };
}

/**
 * Where a Send goes once it's past its warnings: the recipient, unarchived first; a fresh thread; on a PR with no folder
 * of its own, a fixer, fresh or forked from the thread that wrote it; or, for an approval, which never starts one, no
 * thread at all: it's only recorded.
 */
type Route = { to: { threadId: string; title: string | null; environmentId: string | null }; unarchive?: boolean } | { fresh: Fresh } | { fixer: FixerPlace; fork: boolean } | { none: { threadId: string; title: string | null } };


/**
 * Where a Send goes, or the warning that needs your choice first: someone else's PR (`own` false) and the Send's own
 * `notes`, which `force` passes, and the main thread's state, which `thread` answers. A PR with no thread working on it
 * offers a fixer: a fresh thread at its head, or a fork of the thread that wrote it. An approval (`spawn` false) starts
 * no thread: where a Send would, it offers to record the approval anyway. Throws when there's nowhere to send.
 */
async function route(deps: Deps, review: ReviewMeta, own: boolean, notes: string[], { force, thread: choice, startNew }: Choices & Starting, spawn = true): Promise<Route | Warned> {
  const { bb, store } = deps;
  const said = force ? [] : [...own ? [] : [theirPr(review)], ...notes];
  const offers: Offer[] = [];
  const fresh = freshPlace(review);
  // On a PR with no folder of its own, where its fixer would start, read only when a fresh thread is in question.
  let fixer: FixerPlace | null | undefined;
  const fixerNow = async () => spawn && usesFixer(review) ? fixer === undefined ? fixer = await fixerPlace(bb, store, review) : fixer : null;
  // Fresh, or on a PR the fixer you chose; a fork only of a thread that's there.
  const freshRoute = async (): Promise<Route> => {
    const place = await fixerNow();
    return place ? { fixer: place, fork: choice === "fork" && !!place.original } : { fresh };
  };
  const startsFresh = choice === "fresh" || choice === "fork";
  // On a PR, where its Send could go, for the page to offer as a choice rather than a warning; and what else it said.
  let pick: FixerChoice | undefined;
  /** A fresh thread is offered, and on a PR, a fork of the thread that wrote it: Fork costs more, and keeps what it knows. */
  const offerFresh = async (why: string, kind: FixerChoice["why"], thread: string | null = null) => {
    const place = await fixerNow();
    if (place) pick = {
      why: kind, thread, machine: place.machine, ...said.length ? { note: said.join(" ") } : {},
      ...kind === "folder-gone" ? { folder: `${homeShort(review.feature!.path)} on ${review.feature!.machine}` } : {},
    };
    const fork = place?.original ? ` Or fork ${place.original.title ?? "the thread that wrote it"} instead, which keeps what it knows; it costs more, as the fork carries its whole conversation.` : "";
    said.push(`${why} Send starts a fresh thread ${place?.said ?? fresh.said}${place ? ", briefed with what you send" : ""}.${fork}`);
    offers.push("fresh", ...place?.original ? ["fork" as const] : []);
  };
  const threadId = await store.exclusive((tx) => recipientOf(tx, review));
  const unsent = "so no thread gets your approval. Send anyway records it.";
  let routed: Route;
  if (startNew && spawn) {
    // A new thread whatever the main thread's state: the old one is kept, as an implementer.
    routed = await freshRoute();
  } else if (folderGone(review)) {
    const { path, machine } = review.feature!;
    const lost = `BB removed the folder ${homeShort(path)} on ${machine}, and any uncommitted work in it`;
    if (!spawn) {
      if (!force) said.push(`${lost}, ${unsent}`);
      routed = { none: { threadId: threadId ?? "", title: null } };
    } else {
      if (!startsFresh) await offerFresh(`${lost}.`, "folder-gone");
      routed = await freshRoute();
    }
  } else if (!threadId && spawn && usesFixer(review) && await fixerNow()) {
    // Your own PR's feedback, or a patch for one with no folder: a fixer takes it.
    if (!startsFresh) await offerFresh("No thread is working on this PR.", "none");
    routed = await freshRoute();
  } else {
    if (!threadId) throw new Error(`This review has no main thread to send to. Link one with \`bb review thread set ${review.targetKey} <thread-id|self>\`, start one with \`bb review thread new ${review.targetKey}\`, or use Fix in a new thread.`);
    const { thread, state } = await readRecipient(bb, threadId);
    if (unsettled(review, thread)) await settleFolder(deps, review.targetKey, thread!);
    const title = thread ? threadTitle(thread) : null;
    const to = { threadId, title, environmentId: thread?.environmentId ?? null };
    if (state === "gone") {
      if (!spawn) {
        if (!force) said.push(`${title ?? "The main thread"} was deleted, ${unsent}`);
        routed = { none: { threadId, title } };
      } else {
        if (!startsFresh) await offerFresh(`${title ?? "The main thread"} was deleted.`, "deleted", title);
        routed = await freshRoute();
      }
    } else if (state === "archived") {
      if (!spawn) {
        if (!choice && !force) { said.push(`${title ?? "The main thread"} is archived. Unarchive it and send, or Send anyway to record your approval without telling it.`); offers.push("unarchive", "anyway"); }
        routed = choice === "unarchive" ? { to, unarchive: true } : { none: { threadId, title } };
      } else {
        if (!choice) {
          const place = await fixerNow();
          // On a PR with no folder of its own, a fixer first, as for a thread that's moved on; unarchiving is the last choice.
          if (place) {
            await offerFresh(`${title ?? "The main thread"} is archived.`, "archived", title);
            said.push("Or unarchive it and send.");
            offers.push("unarchive");
          } else {
            said.push(`${title ?? "The main thread"} is archived. Unarchive it and send, or start a fresh thread ${fresh.said}.`);
            offers.push("unarchive", "fresh");
          }
        }
        routed = startsFresh ? await freshRoute() : { to, unarchive: true };
      }
    } else routed = { to };
  }
  if (!said.length) return routed;
  // Read already, when a fresh thread was offered.
  const place = offers.includes("fresh") ? await fixerNow() : null;
  return {
    ok: false, warning: said.join(" "), offers: offers.length ? offers : ["anyway"],
    ...offers.includes("fresh") ? { freshWhere: place?.said ?? fresh.said } : {},
    ...offers.includes("fork") ? { forkFrom: place?.original?.title ?? "the thread that wrote it" } : {},
    ...pick ? { choice: pick } : {},
  };
}

/** How a fresh thread in a new worktree learns where it is: not the folder that's gone, nor on the branch it was made from. */
const newWorktree = (shown: Placed, from: string) => ({
  shown: { ...shown, place: shown.place ? { ...shown.place, path: undefined } : shown.place },
  branch: `You're in a new worktree on a branch made from \`${from}\`; commit there.`,
});

/**
 * Send `text` on its route: to the thread after its turn if it's busy, unarchived first, or as a fresh thread's first
 * message; for an approval with no thread to tell, nowhere: it's only recorded.
 */
async function go(deps: Deps, review: Placed, routed: Route, text: string, { setBy = "picker", choice = {}, brief }: Starting & { brief?: string } = {}): Promise<{ threadId: string; title: string | null; delivery: "sent" | "queued"; queued?: string; fresh?: Pick<Thread, "id" | "environmentId">; forked?: true; recorded?: true; execution?: MainThread["execution"] }> {
  const { bb, store } = deps;
  if ("none" in routed) return { ...routed.none, delivery: "sent", recorded: true };
  if ("fixer" in routed && routed.fork) {
    // The fork is the main thread before it's sent anything: a send that fails leaves the next Send going to it.
    const forked = await forkFixer(bb, review, routed.fixer, text, async (thread) => {
      await store.exclusive(async (tx) => {
        const now = await tx.getReview(review.targetKey);
        if (now) await tx.setLifecycle(review.targetKey, mainThreadState(now, thread, Date.now(), "forked", { sha: routed.fixer.sha, at: Date.now() }, { setBy, ...brief ? { brief } : {} }));
      });
      deps.changed(review.targetKey);
    });
    return { threadId: forked.thread.id, title: forked.title, delivery: forked.delivery, ...forked.queued ? { queued: forked.queued } : {}, fresh: forked.thread, forked: true };
  }
  if ("fresh" in routed || "fixer" in routed) {
    if (!review.projectId) throw new Error("This review has no project to start a thread in; re-run `bb review` inside a project.");
    // The Implementation agent, or the call's own choice, never the review agent's.
    const execution = await implementationExecution(bb, store, review.projectId, choice);
    // Named as you named the review, else by its guide's title.
    const title = fixerTitle(review, (await store.getGuide(review.targetKey))?.title);
    // A fixer has no parent thread, so it notifies as yours do, and nothing ends it but you.
    const environment = onMachine("fixer" in routed ? routed.fixer.environment : routed.fresh.environment, execution.hostId);
    try {
      const thread = await bb.sdk.threads.spawn({ projectId: review.projectId, environment, prompt: text, title, ...execution.spawn });
      return { threadId: thread.id, title: threadTitle(thread) ?? title, delivery: "sent", fresh: thread, ...execution.execution ? { execution: execution.execution } : {} };
    } catch (failure) {
      throw "fixer" in routed ? fixerFailed(review, routed.fixer, "Couldn’t start the thread", failure) : new Error(`Couldn’t start the thread: ${error(failure)}`);
    }
  }
  const { threadId, title } = routed.to;
  if (routed.unarchive) await bb.sdk.threads.unarchive({ threadId }).catch((failure) => { throw new Error(`Couldn’t unarchive ${title ?? "the main thread"}: ${error(failure)}`); });
  try {
    const sent = await bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] });
    const queued = sent?.delivery === "queued" ? sent.queuedMessage?.id : undefined;
    return { threadId, title, delivery: sent?.delivery === "queued" ? "queued" : "sent", ...queued ? { queued } : {} };
  } catch (failure) {
    throw new Error(`Couldn’t send to the thread: ${error(failure)}`);
  }
}

/** Your message and the draft's summary, trimmed, as a Send adds them; empty ones are left out. */
function extras(draftBody: string, { message, includeSummary }: SendExtras): { message: string; summary: string } {
  return { message: message?.trim() ?? "", summary: includeSummary ? draftBody.trim() : "" };
}

/** A unified diff, as `git apply` takes it: file headers and at least one hunk. */
const isPatch = (patch: string) => /^(diff --git |--- )/m.test(patch) && /^\+\+\+ /m.test(patch) && /^@@ /m.test(patch);

/**
 * Send the draft comments at `picked` to the review's main thread, after its current turn if it's busy: each gets an
 * id it reports on, and goes as sent in Send n, whose diff, and a folder's revisions and hidden files, are kept as
 * `send:<n>`. Your message leads, the summary follows the comments, then "Don't push until I say" unless the thread may
 * push (`letPush`, else the review's Let it push when done); a fresh thread gets Fix in a new thread's limits on GitHub
 * too. `patch`, for one comment, is the review agent's exact fix, kept on the Send, which the thread applies as written.
 * On your own PR, `github` names threads, review summaries and comments on GitHub that go too, each quoted as its
 * author's, with an id of its own, kept in `threadSends`. With no thread working on a PR, the Send briefs a fixer
 * (src/own-pr.ts). The draft is otherwise as it was.
 */
export async function send(deps: Deps, targetKey: string, picked: readonly CommentLocation[], add: SendExtras & Choices & Starting & { letPush?: boolean; patch?: string; github?: readonly string[] } = {}): Promise<Sent | Warned> {
  const { bb, store } = deps;
  // A comment Submit is posting now can't go to the thread too.
  if (deps.submitReview?.submitting(targetKey)) throw new Error("Submitting this review; try again in a moment.");
  // A thread it starts starts in the PR's repo's project.
  await settleProject(bb, store, targetKey);
  const review = await store.getReview(targetKey);
  if (!review) throw new Error("This review no longer exists.");
  const github = [...new Set(add.github ?? [])];
  if (add.patch !== undefined && (picked.length !== 1 || github.length || !isPatch(add.patch))) throw new Error("A patch goes with one comment, as a unified diff with file headers and hunks, as git apply takes it.");
  if (github.length && (review.kind !== "pr" || review.ownPr !== true)) throw new Error("Only your own PR's threads on GitHub go with a Send: on someone else's, your review answers them.");
  const own = await isOwnChange(review);
  const before = await route(deps, review, own || toJoinedFolder(review), [], add);
  if ("warning" in before) return before;
  const routed = before;
  // The review as routing left it, a folder it settled included: what the message says is read from that.
  const now = (await store.getReview(targetKey)) ?? review;
  const shown = await placed(bb, store, now);
  // Someone else's code reads as theirs.
  const theirs = own ? undefined : review.author ?? null;
  const letPush = add.letPush ?? review.letPush ?? false;
  const fresh = "fresh" in routed ? routed.fresh : null;
  const fixer = "fixer" in routed ? routed : null;
  // A fixer the review started, sent to again: told it works on a branch of its own, never to check out the PR's.
  // Whether it goes to a fixer: the record of the thread the route chose, as the review routing read it had it, so a main
  // thread changed meanwhile can't make a fixer's message a plain one.
  const main = "to" in routed ? recordOf(review, routed.to.threadId) : null;
  const toFixer = !!main && isFixer(main);
  // A fork nothing has reached yet, as when its first send failed: it gets its brief now.
  const unbriefed = toFixer && main!.origin === "forked" && !(now.sends ?? []).some((entry) => entry.threadId === main!.threadId);
  const briefed = unbriefed ? await fixerPlace(bb, store, now) : null;
  const laterFixer = toFixer && !briefed;
  // A fixer works at the PR's head, which hasn't the lines of a comment not on GitHub yet: that one stays, for a main thread in its folder.
  const atHead = !!fixer || toFixer;
  // A Send to an existing thread can name where the PR's branch is already checked out.
  const checkout = "to" in routed && !toFixer
    ? (routed.to.environmentId === now.feature?.environmentId ? await folderBranchLine(bb, now) : null)
      ?? await checkedOutBranchLine(bb, now, routed.to.environmentId).catch(() => null)
    : null;
  const moved = fresh?.from ? newWorktree(shown, fresh.from) : null;
  // A fresh thread is told GitHub's limits as Fix in a new thread is: all of them, or, let push, all but the push.
  // Let push on someone else's PR, from a folder that joined its review: told whose branch a push changes, as Push says.
  const theirBranch = letPush && !own && !fresh && !fixer && !briefed && toJoinedFolder(now) && now.head
    ? `This is ${theirs ? `@${theirs}'s` : "someone else's"} PR: a push puts your commit on their branch, ${inlineCode(now.head)}.` : null;
  const limits = fresh || fixer || briefed ? [letPush ? GUARD_BUT_PUSH : GUARD] : letPush ? theirBranch ? [theirBranch] : [] : [NO_PUSH];
  // What the message says, and what the Send keeps, read in one turn; the comments get their ids now.
  let holding = false;
  try {
    const composed = await store.exclusive(async (tx) => {
      // A review being submitted now could post what this takes: it waits. Once it's taken, Submit waits for it.
      if (deps.submitReview?.submitting(targetKey)) throw new Error("Submitting this review; try again in a moment.");
      deps.submitReview?.sendStarted(targetKey);
      holding = true;
      const draft = await tx.getDraft(targetKey);
      const chosen = draft.comments.filter((comment) => picked.some((at) => sameLocation(at, comment)));
      const comments = atHead ? chosen.filter((comment) => !isLocal(comment)) : chosen;
      const keptLocal = chosen.length - comments.length;
      const now = (await tx.getReview(targetKey)) ?? review;
      const items = await githubItems(tx, now, github);
      if (keptLocal && !comments.length && !items.length) {
        throw new Error(onlyLocal(keptLocal, "sent"));
      }
      // A GitHub item the review no longer has, as one gone from GitHub's window, is left out; the Send says how many.
      if (!comments.length && !items.length || picked.length && !chosen.length) return null;
      // Only your Reopen sends a comment you resolved or dismissed again.
      const settled = comments.find((comment) => comment.state === "resolved" || comment.state === "dismissed");
      if (settled) throw new Error(`The comment on ${settled.file}:${settled.line} is ${settled.state}. Reopen it to send it again.`);
      const unnamed = comments.filter((comment) => !comment.id);
      // A GitHub item sent before keeps its id.
      const unsentItems = items.filter((item) => !now.threadSends?.[githubId(item)]);
      const ids = unnamed.length + unsentItems.length ? await newCommentIds(tx, bb.storage.kv, unnamed.length + unsentItems.length) : [];
      if (unnamed.length) await tx.trackComments(targetKey, unnamed.map((comment, i) => ({ at: comment, id: ids[i] })));
      const named = comments.map((comment) => ({ ...comment, id: comment.id ?? ids[unnamed.indexOf(comment)] })) as Array<DraftComment & { id: string }>;
      const itemIds = items.map((item) => now.threadSends?.[githubId(item)]?.id ?? ids[unnamed.length + unsentItems.indexOf(item)]);
      const patch = await tx.patch(targetKey);
      // LOCAL comments' code is in what Not pushed yet showed.
      const local = named.some(isLocal) ? await tx.getSnapshot(targetKey, NOT_PUSHED) : null;
      const stale = await tx.staleDraftComments(targetKey);
      const preExisting = (await tx.getPreferences()).preferences.knobs.preExistingFindings;
      const files: SnapshotFiles | null = review.feature ? await tx.getSnapshotFiles(targetKey, diffFilesHead(await tx.patchHash(targetKey))) : null;
      const { message, summary } = extras(draft.body, add);
      const texts = [
        ...named.map((comment) => commentText(comment, isLocal(comment) ? local ?? "" : patch, stale, preExisting, { id: comment.id, author: theirs })),
        ...items.map((item, i) => itemText(item, itemIds[i], patch)),
      ];
      const apply = add.patch === undefined ? [] : [
        `I asked the review agent to fix ${named[0].id} itself. Apply its patch as written, with \`git apply\`, and change nothing else for it; if it doesn't apply cleanly, report ${named[0].id} declined with why.`,
        fenced(add.patch, "diff"),
      ];
      // Only GitHub's feedback is to address, not fix as your review's comments are.
      const lead = named.length ? undefined : "feedback";
      const brief = fixer ? { place: fixer.fixer, forked: fixer.fork } : briefed ? { place: briefed, forked: true } : null;
      const opening = brief
        ? fixerBrief(shown, brief.place, { lead: `${named.length ? "Fix these comments from my review of" : "Address this feedback on"} ${prWhat(shown)}.`, intent: (await tx.getGuide(targetKey))?.intent, forked: brief.forked, own, letPush })
        : moved ? where(moved.shown, moved.branch, lead) : where(shown, laterFixer && main ? fixerBranchLine(recordOf(now, main.threadId)?.branch ?? main.branch) : checkout ?? undefined, lead);
      // A fixer sent to again stays on its branch, and is told again what the quoted words are.
      const text = [message, opening, ...texts, ...apply, summary, ...limits, ...laterFixer ? [UNTRUSTED_NOTE] : [], REPORT].filter(Boolean).join("\n\n");
      return { comments: named, items: items.map((item, i) => ({ githubId: githubId(item), id: itemIds[i] })), skipped: github.length - items.length, keptLocal, patch, local, files, text };
    });
    if (!composed) throw new Error(github.length && !picked.length ? `${github.length === 1 ? "That comment is" : "Those comments are"} no longer on GitHub as the review last read it, so there's nothing to send.` : "Those comments are no longer in the draft.");
    const went = await go(deps, shown, routed, composed.text, add);
    const n = await store.exclusive(async (tx) => {
      const now = (await tx.getReview(targetKey)) ?? review;
      const n = Math.max(0, ...(now.sends ?? []).map((entry) => entry.n)) + 1;
      await tx.saveSnapshot(targetKey, sendKey(n), composed.patch);
      if (composed.files) await tx.saveSnapshotFiles(targetKey, sendKey(n), composed.files);
      if (composed.local) await tx.saveSnapshot(targetKey, localSendKey(n), composed.local);
      // Each comment as it went, with no report yet; one edited meanwhile is open again, for the next Send.
      const { comments } = await tx.getDraft(targetKey);
      const unchanged = composed.comments.filter((sent) => comments.some((comment) => sameLocation(comment, sent) && comment.body === sent.body));
      if (unchanged.length) await tx.trackComments(targetKey, unchanged.map((comment) => ({ at: comment, state: "sent" as const, sendN: n, claim: undefined })));
      const at = Date.now();
      const entry: SendEntry = { n, at, threadId: went.threadId, ids: [...composed.comments.map((comment) => comment.id), ...composed.items.map((item) => item.id)], ...add.patch === undefined ? {} : { patch: add.patch }, ...went.queued ? { queued: went.queued } : {}, ...letPush ? { letPush: true as const } : {} };
      // 1.7.0's record, which its Send to thread reads: comments sent to this thread before stay marked, one sent again is marked now.
      const earlier = now.sent?.threadId === went.threadId ? now.sent.comments.filter((comment) => !composed.comments.some((sent) => sameLocation(sent, comment))) : [];
      await tx.setLifecycle(targetKey, {
        sends: [...now.sends ?? [], entry],
        sent: { at, threadId: went.threadId, title: went.title, comments: [...earlier, ...composed.comments.map(({ file, line, side, body }) => ({ file, line, side, body, at }))] },
        // A GitHub item sent again waits for its new report.
        ...composed.items.length ? { threadSends: { ...now.threadSends, ...Object.fromEntries(composed.items.map((item) => [item.githubId, { id: item.id, sendN: n }])) } } : {},
        // The comments supersede an approval sent before them.
        approvalSent: null,
        // A fork is the main thread already.
        ...went.fresh && now.mainThread?.threadId !== went.fresh.id ? mainThreadState(now, went.fresh, at, went.forked ? "forked" : "fresh", "fixer" in routed ? { sha: routed.fixer.sha, at } : undefined, { setBy: add.setBy ?? "picker", ...went.execution ? { execution: went.execution } : {} }) : {},
      });
      await settleFixes(tx, targetKey);
      await pruneDiffs(tx, (await tx.getReview(targetKey))!);
      return n;
    });
    if (went.fresh) await settleFolder(deps, targetKey, went.fresh);
    deps.changed(targetKey);
    bb.realtime.publish(`draft:${targetKey}`, {});
    return { ok: true, delivery: went.delivery, threadId: went.threadId, title: went.title, sendN: n, ids: [...composed.comments.map((comment) => comment.id), ...composed.items.map((item) => item.id)], ...composed.skipped ? { skipped: composed.skipped } : {}, ...composed.keptLocal ? { keptLocal: composed.keptLocal } : {} };
  } finally {
    if (holding) deps.submitReview?.sendEnded(targetKey);
  }
}

/** On a PR whose folder is there, the branch a thread in it stays on: it's checked out there already. */
async function folderBranchLine(bb: BbPluginApi, review: ReviewMeta): Promise<string | null> {
  const feature = review.kind === "pr" && !review.feature?.folderGone ? review.feature : null;
  if (!feature) return null;
  // Only while the folder is on that branch now: moved to another, 2.1's line, to check it out, says what's true.
  const branch = feature.workBranch ?? feature.branch;
  const env = await (async () => bb.sdk.environments.get({ environmentId: feature.environmentId }))().catch(() => null);
  if (env?.branchName !== branch) return null;
  return `Stay on ${inlineCode(branch)}.${review.headSha ? ` I reviewed commit \`${review.headSha.slice(0, 7)}\`.` : ""}`;
}

/** A thread as the review records it, its main thread or one before: whether it's a fixer, and its branch. */
const recordOf = (review: ReviewMeta, threadId: string) => [review.mainThread, ...[...review.implementers ?? []].reverse()].find((main) => main?.threadId === threadId) ?? null;

/** A GitHub item's id: its thread's, or its review summary's or comment's, as GitHub names them. */
const githubId = (item: Awaited<ReturnType<typeof githubItems>>[number]) => item.kind === "thread" ? item.thread.id : item.item.id;

/** A PR as a fixer's brief names it: 'acme/web PR #12, "Retry uploads"'. */
const prWhat = (review: Placed) => `${review.repo} PR #${review.number}${review.title ? `, ${JSON.stringify(review.title.replace(/\s+/g, " ").trim())}` : ""}`;

/**
 * Tell the review's main thread you approve the change as is, after its current turn if it's busy, and record it against
 * the diff you approved, `revision`, the one your page shows. With comments not yet sent, or once told for this diff,
 * it warns first. It starts no thread: with none to tell, it's only recorded, once you say so.
 */
export async function sendApproval(deps: Deps, targetKey: string, revision: string | undefined, add: SendExtras & Choices = {}): Promise<{ ok: true; delivery: "sent" | "queued"; title: string | null; threadId: string; recorded?: true } | Warned> {
  const { bb, store } = deps;
  const { review, open, body } = await store.exclusive(async (tx) => {
    // Only the diff you saw, as submit checks it: not one that changed since, or a guide still rebuilding.
    await requireReviewRevision(tx, targetKey, revision);
    const draft = await tx.getDraft(targetKey);
    return { review: await tx.getReview(targetKey), open: draft.comments.filter((comment) => !comment.state || comment.state === "open").length, body: draft.body };
  });
  if (!review) throw new Error("This review no longer exists.");
  const notes = [
    ...open ? [`Your draft has ${open} comment${open === 1 ? "" : "s"} you haven’t sent. Send ${open === 1 ? "it" : "them"} instead, or send Approved anyway?`] : [],
    ...review.approvalSent && review.approvalSent.revision === revision ? [`You already told ${review.approvalSent.title ?? "the thread"} you approve this diff.`] : [],
  ];
  const routed = await route(deps, review, await isOwnChange(review) || toJoinedFolder(review), notes, add, false);
  if ("warning" in routed) return routed;
  const shown = await placed(bb, store, review);
  const { message, summary } = extras(body, add);
  const went = await go(deps, shown, routed, [`${header(shown)}\n${APPROVED}`, message, summary].filter(Boolean).join("\n\n"));
  // The page shows `revision`, or the check above refused.
  await store.setLifecycle(targetKey, { approvalSent: { at: Date.now(), threadId: went.threadId, title: went.title, revision: revision! } });
  deps.changed(targetKey);
  return { ok: true, delivery: went.delivery, title: went.title, threadId: went.threadId, ...went.recorded ? { recorded: true as const } : {} };
}

/**
 * End each approval that no longer covers the diff its review shows, as one kept from before 1.10.0 may not: from then
 * on, another diff ends one as it's saved (src/store.ts). A diff pruneOldDiffs dropped isn't another. Returns the reviews
 * whose approval it ended.
 */
export async function endOutlivedApprovals(store: AsyncStore): Promise<string[]> {
  return store.exclusive(async (tx) => {
    const ended: string[] = [];
    for (const review of await tx.listReviews()) {
      if (!review.approvalSent || !await tx.hasPatch(review.targetKey) || review.approvalSent.revision === await reviewRevision(tx, review.targetKey)) continue;
      await tx.setLifecycle(review.targetKey, { approvalSent: null });
      ended.push(review.targetKey);
    }
    return ended;
  });
}

/** Send to `threadId` from now on, one working in the review's folder while it's there: not archived, and not one of this plugin's agents. Each refusal names what to do next. */
export async function setMainThread(deps: Deps, targetKey: string, threadId: string, setBy: NonNullable<MainThread["setBy"]> = "picker"): Promise<{ ok: boolean; error?: string }> {
  const { bb, store } = deps;
  const review = await store.getReview(targetKey);
  if (!review) return { ok: false, error: "This review no longer exists." };
  const { thread, state } = await readRecipient(bb, threadId).catch(() => ({ thread: null, state: "unread" as const }));
  if (state === "unread") return { ok: false, error: "Couldn’t read that thread from BB. Try again in a moment." };
  if (!thread || state === "gone") return { ok: false, error: `That thread was deleted. Choose another, or start one with \`bb review thread new ${targetKey}\`.` };
  if (state === "archived") return { ok: false, error: `${threadTitle(thread) ?? "That thread"} is archived. Unarchive it first (\`bb thread unarchive ${threadId}\`), or choose another.` };
  // A review's agents and guide writers are hidden; a fix thread the plugin started is yours to send to.
  if (thread.visibility === "hidden" || await store.exclusive(async (tx) => !!await assistantReview(tx, threadId) || !!await tx.generationOf(threadId))) {
    return { ok: false, error: "That thread is one of Code Review Workspace’s agents. Choose a thread working on the change." };
  }
  if (review.feature && !review.feature.folderGone && !usesFixer(review) && thread.environmentId !== review.feature.environmentId) {
    const { environmentId, path } = review.feature;
    return { ok: false, error: `That thread works in another folder. Choose one working in ${homeShort(path)}: start one there with \`bb review thread new ${targetKey}\`, or with \`bb thread spawn --environment ${environmentId}\` and then \`bb review thread set ${targetKey} <thread-id>\`.` };
  }
  await store.exclusive(async (tx) => {
    const now = await tx.getReview(targetKey);
    if (!now || now.mainThread?.threadId === threadId) return;
    // A fixer chosen again stays one: its record and branch go with it.
    const before = recordOf(now, threadId);
    const state = before && isFixer(before) ? mainThreadState(now, thread, Date.now(), before.origin, before.fixer, { setBy }) : mainThreadState(now, thread, Date.now(), "adopted", undefined, { setBy });
    await tx.setLifecycle(targetKey, before?.branch && state.mainThread ? { ...state, mainThread: { ...state.mainThread, branch: before.branch } } : state);
  });
  deps.changed(targetKey);
  return { ok: true };
}

/** Leave the review with no main thread: the one it had is kept, unarchived, among its implementers. */
export async function detachMainThread(deps: Deps, targetKey: string): Promise<{ ok: boolean; error?: string }> {
  const detached = await deps.store.exclusive(async (tx) => {
    const now = await tx.getReview(targetKey);
    if (!now) return "This review no longer exists.";
    if (!now.mainThread) return `This review has no main thread to detach. Link one with \`bb review thread set ${targetKey} <thread-id|self>\`.`;
    await tx.setLifecycle(targetKey, detachedState(now, Date.now()));
    return null;
  });
  if (detached) return { ok: false, error: detached };
  deps.changed(targetKey);
  return { ok: true };
}

/** What starting an implementation thread may say and choose: its brief, its agent, a fork of the thread before, and the open comments. */
export interface StartOptions { brief?: string; choice?: ExecutionChoice; fork?: boolean; withOpenComments?: boolean; setBy?: NonNullable<MainThread["setBy"]>; from?: WordsFrom; /** Let it push for this start, over the review's. */ letPush?: boolean }

/** Whose words a brief or message is: the reviewer's own, typed in the page or a command, or the review agent's. */
export type WordsFrom = "reviewer" | "agent";
/**
 * Free text for the main thread, as its sender wrote it: the reviewer's as is; the review agent's introduced as its,
 * and fenced as data, since it may quote the PR or GitHub, with what to take from it.
 */
export function wordsFor(text: string, from: WordsFrom = "reviewer"): string {
  return from === "agent" ? `The review agent, at the reviewer's ask:\n${untrusted("the review agent", text)}\n${UNTRUSTED_NOTE}` : text;
}
export type Started = { ok: true; threadId: string; title: string | null; environmentId: string | null; machine: string | null; delivery: "sent" | "queued" } | { ok: false; error: string };

/** The ids of the comments out with `threadId`, not yet reported, by Send: what a thread that takes over from it inherits. */
async function openWith(tx: AsyncStore, review: ReviewMeta, threadId: string): Promise<string[]> {
  const waiting = new Set((review.sends ?? []).filter((send) => send.threadId === threadId && send.readyAt === undefined).map((send) => send.n));
  if (!waiting.size) return [];
  const out = commentsOut(await draftsOut(tx, review), review.threadSends);
  return out.filter((comment) => waiting.has(comment.sendN) && !reported(comment.claim)).map((comment) => comment.id);
}

/**
 * Start a thread to be the review's main thread, where a fresh one goes (its folder, a new worktree from its branch once
 * the folder's gone, or on a PR with no folder, a fixer at its head; else its project), told what it's for: `brief`,
 * and with a main thread already, a handoff naming it and the comments out with it, which move to the new thread so it
 * reports on them. `fork` forks that thread instead, which keeps what it knows. The thread before stays, unarchived, an
 * implementer. `withOpenComments` sends the draft's open comments with it, as a Send. It runs on the Implementation
 * agent, else the project's defaults, or what `choice` says.
 */
export async function startMainThread(deps: Deps, targetKey: string, options: StartOptions = {}): Promise<Started> {
  const { bb, store } = deps;
  const { brief, choice = {}, fork = false, withOpenComments = false, setBy = "picker", from = "reviewer" } = options;
  // A fork carries the thread it's of: its agent, and its machine.
  if (fork && (choice.hostId || choice.providerId || choice.model || choice.reasoningLevel)) {
    return { ok: false, error: "A fork keeps the old thread's agent and machine, so --fork doesn't take --machine, --provider, --model or --effort. Leave out --fork for a fresh thread on them, or leave them out to fork." };
  }
  await settleProject(bb, store, targetKey);
  const review = await store.getReview(targetKey);
  if (!review) return { ok: false, error: "This review no longer exists." };
  const fresh = freshPlace(review);
  if (choice.hostId && fresh.environment?.type === "reuse" && choice.hostId !== review.feature?.hostId) {
    return { ok: false, error: `This review's folder is on ${review.feature!.machine}, so its thread runs there. Leave out --machine.` };
  }
  const old = await store.exclusive(async (tx) => {
    const id = await recipientOf(tx, review);
    return id ? { threadId: id, inherits: await openWith(tx, review, id) } : null;
  });
  const oldTitle = old ? await bb.sdk.threads.get({ threadId: old.threadId }).then(threadTitle, () => null) : null;
  const placedNow = await placed(bb, store, review);
  const moved = fresh.from ? newWorktree(placedNow, fresh.from) : null;
  const shown = moved?.shown ?? placedNow;
  const letPush = options.letPush ?? review.letPush ?? false;
  const told = old
    ? `You take over from @thread:${old.threadId} as this review's implementation thread: I'll send my comments here, each with an id and how to report on it.`
    : "You're this review's main thread now: I'll send my comments here, each with an id and how to report on it.";
  const handoff = [
    ...old?.inherits.length ? [`These comments I sent it are yours now, to fix and report on: ${old.inherits.join(", ")}. Read them in @thread:${old.threadId}.`] : [],
    ...brief?.trim() ? [wordsFor(brief.trim(), from)] : [],
  ];
  let went: Awaited<ReturnType<typeof go>>;
  let fixer: FixerPlace | null = null;
  let ids: string[] = [];
  try {
    // A PR with no folder of its own gets a fixer at its head.
    fixer = usesFixer(review) ? await fixerPlace(bb, store, review) : null;
    if (fork && !old && !fixer?.original) return { ok: false, error: `There's no thread to fork: this review has no main thread. Leave out --fork for a fresh thread.` };
    if (withOpenComments) {
      const open = (await store.getDraft(targetKey)).comments.filter((comment) => (!comment.state || comment.state === "open") && comment.file);
      if (!open.length) return { ok: false, error: "The draft has no open comments to send. Leave out --with-open-comments." };
      if (fork) return { ok: false, error: "--fork and --with-open-comments don't go together: fork it, then Send the comments to it." };
      const sent = await send(deps, targetKey, open, { message: [told, ...handoff].join("\n\n"), force: true, startNew: true, setBy, choice, letPush });
      if (!sent.ok) return { ok: false, error: sent.warning };
      ids = sent.ids;
      const now = await store.getReview(targetKey);
      went = { threadId: sent.threadId, title: sent.title, delivery: sent.delivery, fresh: { id: sent.threadId, environmentId: now?.mainThread?.threadId === sent.threadId ? now.mainThread.environmentId : null } };
    } else {
      const lead = fixer
        ? fixerBrief(shown, fork && old ? { ...fixer, original: { threadId: old.threadId, title: oldTitle } } : fixer, { lead: told, intent: (await store.getGuide(targetKey))?.intent, forked: fork, own: await isOwnChange(review), letPush })
        : [`${header(shown)}\n${told}`, moved?.branch ?? (fresh.environment?.type === "reuse" ? await folderBranchLine(bb, review) : null) ?? branchLine(shown)].join("\n\n");
      const text = [lead, ...handoff, letPush ? GUARD_BUT_PUSH : GUARD, ...old?.inherits.length ? [REPORT] : []].join("\n\n");
      if (fork && !fixer) went = await forkInPlace(deps, shown, old!.threadId, oldTitle, fresh, text, { setBy, ...brief ? { brief } : {} });
      else went = await go(deps, shown, fixer ? { fixer: fork && old ? { ...fixer, original: { threadId: old.threadId, title: oldTitle } } : fixer, fork } : { fresh }, text, { setBy, choice, ...brief ? { brief } : {} });
    }
  } catch (failure) {
    return { ok: false, error: error(failure) };
  }
  const threadId = went.threadId;
  await store.exclusive(async (tx) => {
    const now = await tx.getReview(targetKey);
    if (!now || !went.fresh) return;
    const at = Date.now();
    const made = { setBy, ...brief?.trim() ? { brief: brief.trim() } : {}, ...went.execution ? { execution: went.execution } : {} };
    const state = now.mainThread?.threadId === threadId
      ? { mainThread: { ...now.mainThread, ...made } }
      : mainThreadState(now, went.fresh, at, fork ? "forked" : "fresh", fixer ? { sha: fixer.sha, at } : undefined, made);
    // The comments out with the thread before go with the handoff: the new one reports on them, and ready finishes them.
    const inherits = old?.threadId;
    const sends = inherits ? (now.sends ?? []).map((entry) => entry.threadId === inherits && entry.readyAt === undefined ? { ...entry, threadId } : entry) : now.sends;
    await tx.setLifecycle(targetKey, { ...state, ...sends ? { sends } : {} });
  });
  if (went.fresh) await settleFolder(deps, targetKey, went.fresh);
  deps.changed(targetKey);
  const link = await mainThreadLink(deps, targetKey).catch(() => null);
  const environmentId = (await store.getReview(targetKey))?.mainThread?.environmentId ?? went.fresh?.environmentId ?? null;
  return { ok: true, threadId, title: went.title, environmentId, machine: link?.threadId === threadId ? link.machine ?? null : null, delivery: went.delivery };
}

/**
 * Fork `sourceThreadId` where a fresh thread for a review with a folder goes, as forkFixer does a PR's, then send it
 * `text`; the fork is the main thread once it's made, so a send that fails leaves the next Send going to it.
 */
async function forkInPlace(deps: Deps, review: Placed, sourceThreadId: string, sourceTitle: string | null, fresh: Fresh, text: string, made: Pick<MainThread, "setBy" | "brief">): Promise<Awaited<ReturnType<typeof go>>> {
  const { bb, store } = deps;
  const title = fixerTitle(review);
  let thread: Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["fork"]>>;
  try {
    thread = await bb.sdk.threads.fork({ sourceThreadId, environment: fresh.environment, title });
  } catch (failure) {
    throw new Error(`Couldn’t fork ${sourceTitle ?? "the main thread"}: ${error(failure)}. Leave out --fork for a fresh thread.`);
  }
  await store.exclusive(async (tx) => {
    const now = await tx.getReview(review.targetKey);
    if (now) await tx.setLifecycle(review.targetKey, mainThreadState(now, thread, Date.now(), "forked", undefined, made));
  });
  try {
    const sent = await bb.sdk.threads.send({ threadId: thread.id, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] });
    const queued = sent?.delivery === "queued" ? sent.queuedMessage?.id : undefined;
    return { threadId: thread.id, title: threadTitle(thread) ?? title, delivery: queued ? "queued" : "sent", ...queued ? { queued } : {}, fresh: thread, forked: true };
  } catch (failure) {
    throw new Error(`Forked ${sourceTitle ?? "the main thread"} as ${threadTitle(thread) ?? title}, now the main thread, but couldn’t send it its brief: ${error(failure)}. Send it with \`bb thread tell ${thread.id}\`.`);
  }
}

/**
 * Fix in a new thread: the draft comments at `picked` go to a new thread as a Send, each with an id it reports on, and
 * it becomes the review's main thread, the one before kept as an implementer. It starts where a fresh thread goes, on
 * the Implementation agent. On someone else's PR it warns first, and `force` starts it. A comment not on GitHub yet
 * stays out (`keptLocal`), as a thread at the PR's head hasn't its line. The draft is otherwise as it was.
 */
export async function startFixThread(deps: Deps, targetKey: string, picked: readonly CommentLocation[], force = false): Promise<{ ok: true; threadId: string; title: string; keptLocal?: number } | { ok: false; warning: string; offers: ["anyway"] }> {
  const { bb, store } = deps;
  await settleProject(bb, store, targetKey);
  const review = await store.getReview(targetKey);
  if (!review) throw new Error("This review no longer exists.");
  if (!force && !(await isOwnChange(review))) return { ok: false, warning: `${theirPr(review)} Start a thread to fix it anyway?`, offers: ["anyway"] };
  if (!review.projectId) throw new Error("This review has no associated project; re-run `bb review` inside a project.");
  const { chosen, sendOn, guideTitle } = await store.exclusive(async (tx) => ({
    chosen: (await tx.getDraft(targetKey)).comments.filter((comment) => picked.some((at) => sameLocation(at, comment))),
    sendOn: (await tx.getPreferences()).preferences.knobs.sendToThread, guideTitle: (await tx.getGuide(targetKey))?.title,
  }));
  const comments = chosen.filter((comment) => !isLocal(comment));
  const keptLocal = chosen.length - comments.length;
  if (!comments.length) throw new Error(keptLocal ? onlyLocal(keptLocal, "started", sendOn) : "Those comments are no longer in the draft.");
  // With Send comments to the main thread off, it's only handed the comments: the draft stays as it is, and the review
  // gets no main thread, as before Fix in a new thread became a Send.
  if (!sendOn) {
    const { patch, stale, preExisting } = await store.exclusive(async (tx) => ({ patch: await tx.patch(targetKey), stale: await tx.staleDraftComments(targetKey), preExisting: (await tx.getPreferences()).preferences.knobs.preExistingFindings }));
    const shown = await placed(bb, store, review);
    const went = await go(deps, shown, { fresh: { environment: { type: "project-default" }, said: "in the review’s project" } }, fixMessage(shown, comments, patch, stale, preExisting));
    return { ok: true, threadId: went.threadId, title: went.title ?? fixerTitle(shown, guideTitle), ...keptLocal ? { keptLocal } : {} };
  }
  const sent = await send(deps, targetKey, comments, { force: true, startNew: true, setBy: "picker" });
  if (!sent.ok) return { ok: false, warning: sent.warning, offers: ["anyway"] };
  // Its title names the review as you named it.
  const title = sent.title ?? fixerTitle(await placed(bb, store, review), guideTitle);
  return { ok: true, threadId: sent.threadId, title, ...keptLocal ? { keptLocal } : {} };
}

/** A message that didn't go: why, and with `offers`, what the same call with force does. */
export type MessageWarned = { ok: false; warning: string; offers: Array<"anyway" | "start"> };

/**
 * Send free text to the review's main thread, after its turn if it's busy: no comment needed, and nothing to report on.
 * With no main thread, or one archived or deleted, it warns, offering a new one; someone else's PR warns first, and
 * `force` sends.
 */
export async function sendMessage(deps: Deps, targetKey: string, text: string, force = false, from: WordsFrom = "reviewer"): Promise<{ ok: true; delivery: "sent" | "queued"; threadId: string; title: string | null } | MessageWarned> {
  const { bb, store } = deps;
  const review = await store.getReview(targetKey);
  if (!review) throw new Error("This review no longer exists.");
  if (!text.trim()) throw new Error("The message is empty.");
  const threadId = await store.exclusive((tx) => recipientOf(tx, review));
  const start = `Start one with \`bb review thread new ${targetKey} --brief …\`, or link one with \`bb review thread set ${targetKey} <thread-id>\`.`;
  if (!threadId) return { ok: false, warning: `This review has no main thread to tell. ${start}`, offers: ["start"] };
  const { thread, state } = await readRecipient(bb, threadId);
  const title = thread ? threadTitle(thread) : null;
  if (state === "gone") return { ok: false, warning: `${title ?? "The main thread"} was deleted. ${start}`, offers: ["start"] };
  if (state === "archived") return { ok: false, warning: `${title ?? "The main thread"} is archived. Unarchive it (\`bb thread unarchive ${threadId}\`), or start a new one: ${start}`, offers: ["start"] };
  if (!force && !(await isOwnChange(review) || toJoinedFolder(review))) return { ok: false, warning: theirPr(review), offers: ["anyway"] };
  const shown = await placed(bb, store, review);
  const went = await go(deps, shown, { to: { threadId, title, environmentId: thread?.environmentId ?? null } }, `${header(shown)}\n${wordsFor(text.trim(), from)}`);
  return { ok: true, delivery: went.delivery, threadId, title };
}

/** Whether the thread `bb review` ran in got the review's comments: a Send went to it, or 1.7.0's record of one. */
const sentTo = (review: ReviewMeta, threadId: string) => (review.sends ?? []).some((send) => send.threadId === threadId) || review.sent?.threadId === threadId;

/**
 * Reviews whose comments went to the thread `bb review` ran in, when that made it their recipient, keep it: once, each
 * review with no main thread whose source thread a Send went to gets it as its main thread, adopted by bb review. One
 * that got no Send there isn't linked: its errors name `bb review thread set`. A thread BB can't read, or that's
 * deleted, archived, hidden or one of this plugin's agents, isn't adopted. Returns the reviews it linked.
 */
export async function adoptSourceThreads(bb: BbPluginApi, store: AsyncStore): Promise<string[]> {
  const DONE = "adopted-source-threads";
  if (await bb.storage.kv.get<boolean>(DONE)) return [];
  const candidates = (await store.listReviews()).filter((review) => review.sourceThreadId && !review.mainThread && !review.mergedInto && sentTo(review, review.sourceThreadId));
  const linked: string[] = [];
  for (const review of candidates) {
    const threadId = review.sourceThreadId!;
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    if (!thread || thread.deletedAt || thread.archivedAt || thread.visibility === "hidden") continue;
    const done = await store.exclusive(async (tx) => {
      const now = await tx.getReview(review.targetKey);
      if (!now || now.mainThread || now.sourceThreadId !== threadId || !sentTo(now, threadId) || await assistantReview(tx, threadId) || await tx.generationOf(threadId)) return false;
      const at = now.sourceThreadAt ?? Date.now();
      await tx.setLifecycle(review.targetKey, { mainThread: { threadId, environmentId: thread.environmentId ?? null, origin: "adopted", since: at, setBy: "bb review" } });
      return true;
    });
    if (done) linked.push(review.targetKey);
  }
  await bb.storage.kv.set(DONE, true);
  return linked;
}

/**
 * A Send's message that waited in its thread's queue: taken, it's no longer queued; deleted from the queue before the
 * thread took it, its comments were never sent, so they're open again for the next Send, and the Send is dropped.
 */
export async function settleQueued(deps: Deps, entry: { id: string; threadId: string }, taken: boolean) {
  const { store } = deps;
  const changed = await store.exclusive(async (tx) => {
    const keys: string[] = [];
    for (const review of await tx.listReviews()) {
      const send = review.sends?.find((s) => s.queued === entry.id && s.threadId === entry.threadId);
      if (!send) continue;
      if (!taken) {
        const { comments } = await tx.getDraft(review.targetKey);
        await tx.trackComments(review.targetKey, comments.filter((comment) => comment.state === "sent" && comment.sendN === send.n).map((comment) => ({ at: comment, state: "open" as const, sendN: undefined })));
      }
      await tx.setLifecycle(review.targetKey, { sends: taken ? review.sends!.map((s) => s === send ? { ...s, queued: undefined } : s) : review.sends!.filter((s) => s !== send) });
      if (!taken) await settleFixes(tx, review.targetKey);
      keys.push(review.targetKey);
    }
    return keys;
  });
  for (const key of changed) {
    deps.changed(key);
    deps.bb.realtime.publish(`draft:${key}`, {});
  }
}

const off = "Send to thread is off in Review settings.";

export function register(deps: ServeDeps) {
  // Who's asking in the review agent's turn (src/asking.ts): a turn the plugin started never sends.
  const { bb, store, changed, classify } = deps;
  const sendOn = async () => (await store.getPreferences()).preferences.knobs.sendToThread;
  const handlers = {
    async getSourceThread({ targetKey }) {
      if (!await sendOn()) return { thread: null };
      return { thread: await mainThreadLink(deps, targetKey) };
    },
    async sendToSourceThread({ targetKey, comments, threads, message, includeSummary, letPush, force, thread }) {
      if (!await sendOn()) throw new Error(off);
      const sent = await send(deps, targetKey, comments, { message, includeSummary, letPush, force, thread, ...threads?.length ? { github: threads } : {} });
      return sent.ok ? { ok: true, delivery: sent.delivery, title: sent.title, threadId: sent.threadId, sendN: sent.sendN, ...sent.skipped ? { skipped: sent.skipped } : {}, ...sent.keptLocal ? { keptLocal: sent.keptLocal } : {} } : sent;
    },
    async sendApprovalToSourceThread({ targetKey, revision, message, includeSummary, force, thread }) {
      if (!await sendOn()) throw new Error(off);
      return sendApproval(deps, targetKey, revision, { message, includeSummary, force, thread });
    },
    async sendNow({ targetKey, comment, letPush, force, thread }) {
      if (!await sendOn()) return { ok: false, error: off };
      try {
        // A draft comment, or on your own PR, a thread, review summary or comment on GitHub.
        const sent = "file" in comment ? await send(deps, targetKey, [comment], { letPush, force, thread }) : await send(deps, targetKey, [], { letPush, force, thread, github: [comment.threadId] });
        return sent.ok ? { ok: true, sent: { id: sent.ids[0], sendN: sent.sendN, threadId: sent.threadId, title: sent.title, delivery: sent.delivery } } : sent;
      } catch (failure) {
        return { ok: false, error: error(failure) };
      }
    },
    async setLetPush({ targetKey, letPush }) {
      if (!await sendOn()) return { ok: false, error: off };
      const found = await store.exclusive(async (tx) => {
        if (!await tx.getReview(targetKey)) return false;
        await tx.setLifecycle(targetKey, { letPush });
        return true;
      });
      if (!found) return { ok: false, error: "This review no longer exists." };
      changed(targetKey);
      return { ok: true };
    },
    async setMainThread(input) {
      if (!await sendOn()) return { ok: false, error: off };
      if (!("fresh" in input)) return setMainThread(deps, input.targetKey, input.threadId);
      const { targetKey, brief, machine, provider, model, effort, fork, withOpenComments, letPush } = input;
      const choice: ExecutionChoice = { ...machine ? { hostId: machine } : {}, ...provider ? { providerId: provider } : {}, ...model ? { model } : {}, ...effort ? { reasoningLevel: effort } : {} };
      const started = await startMainThread(deps, targetKey, { ...brief ? { brief } : {}, choice, fork, withOpenComments, setBy: "picker", ...letPush === undefined ? {} : { letPush } });
      return started.ok ? { ok: true, threadId: started.threadId } : started;
    },
  } satisfies Partial<RpcHandlers>;

  const events: EventListeners = {
    "message.dispatched": [({ entry }) => settleQueued(deps, entry, true)],
    "message.cancelled": [({ entry }) => settleQueued(deps, entry, false)],
  };

  bb.agents.registerTool({
    name: "send_now",
    description: "Send one of the reviewer's draft comments to the review's main thread now, the thread that writes the code, to fix: it gets an id the thread reports on, and goes after the thread's current turn. With patch, your exact fix goes with it, for the thread to apply as written. Nothing goes to GitHub.",
    instructions: `When the reviewer asks to have a comment fixed ("fix this", "send it"), send it with send_now and say so; add the comment with add_draft_comment first if the line has none. When they say you do it, write the exact unified diff that fixes it, against the code as it is now, and pass it as patch: the main thread applies it as written, so the folder keeps one writer; on a PR with no thread working on it, a fresh thread at the PR's head applies it. Don't change the code, or push, yourself. If it comes back with a warning, tell the reviewer in a line, and call again only as they choose: force: true to send anyway, with thread: "unarchive", "fresh" or "fork" when it offers those. In a turn the reviewer didn't start, it sends nothing: suggest it instead. ${ONLY_WITH_THESE_TOOLS}`,
    parameters: z.object({
      file: z.string().describe("The draft comment's file, exactly as the diff shows it."),
      line: z.number().int().min(1).max(2_147_483_647).describe("The draft comment's line (a range's last)."),
      side: z.enum(["RIGHT", "LEFT"]).optional().describe("RIGHT, the default, or LEFT for a comment on a removed line."),
      patch: z.string().max(200_000).optional().describe("When the reviewer said you do it: the exact unified diff that fixes this comment, with file headers and hunks, as git apply takes it."),
      force: z.boolean().optional().describe("Send past the warning the last call gave, once the reviewer says so."),
      thread: z.enum(["unarchive", "fresh", "fork"]).optional().describe("As the warning offered: unarchive the main thread, start a fresh thread, or on a PR, fork the thread that wrote it."),
    }),
    execute: async ({ file, line, side = "RIGHT", patch, force, thread }, { threadId }) => {
      const targetKey = await store.exclusive((tx) => assistantReview(tx, threadId));
      if (!targetKey) return failed("This conversation is no longer a review's assistant, so it has no comments to send.");
      const away = await mergedAway(store, targetKey);
      if (away) return failed(away);
      const { knobs } = (await store.getPreferences()).preferences;
      // Settings' switch holds at once, though a running agent keeps the tools it started with.
      if (!knobs.reviewAgentActs) return failed("Settings has the review agent only draft now, so nothing was sent. The reviewer can send it with Send now on the comment.");
      if (!knobs.sendToThread) return failed(`${off} Nothing was sent; the reviewer can turn it on there.`);
      const turn = await classify(threadId).catch(() => ({ asking: "unattended" as const, message: null }));
      if (turn.asking === "unattended") return failed("Not sent: no one asked for it in this turn, and a turn the reviewer didn't start never sends. Suggest it in your reply; the reviewer sends it with Send now on the comment.");
      let sent: Sent | Warned;
      try {
        sent = await send(deps, targetKey, [{ file, line, side }], { force, thread, ...patch === undefined ? {} : { patch } });
      } catch (failure) {
        return failed(`Not sent: ${error(failure)}`);
      }
      if (!sent.ok) return { content: [{ type: "text", text: `Not sent yet. ${sent.warning} Tell the reviewer, and call send_now again only as they choose: ${sent.offers.map((offer) => offer === "anyway" ? "force: true" : `force: true, thread: "${offer}"`).join(", or ")}.` }] };
      const to = sent.title ?? "the main thread";
      // In the review's activity, with the thread that asked, as the review agent's other actions are.
      const from = turn.message?.senderThreadId ?? null;
      const fromTitle = from ? await bb.sdk.threads.get({ threadId: from }).then((asker) => asker.title ?? undefined, () => undefined) : undefined;
      await store.exclusive(async (tx) => {
        const now = await tx.getReview(targetKey);
        if (now) await tx.setLifecycle(targetKey, { activity: [...now.activity ?? [], { at: Date.now(), text: `Sent ${sent.ids[0]} on ${file}:${line} to ${to}${patch === undefined ? "" : ", with a patch"}`, asking: turn.asking, ...from ? { from } : {}, ...fromTitle ? { fromTitle } : {} }] });
      });
      changed(targetKey);
      return { content: [{ type: "text", text: `Sent as ${sent.ids[0]} in Send ${sent.sendN} to ${to}${sent.delivery === "queued" ? ", which is busy: it gets it when its current turn ends" : ""}.${patch === undefined ? "" : " It applies your patch as written."} Tell the reviewer.` }] };
    },
  });
  return { handlers, events };
}
