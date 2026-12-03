import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { renameOverviewChapter, type Guide } from "./guide";
import { diffSide, isLocal, isSummary, postedBody, rangeOf, sameLocation, SUMMARY_AT, type Claim, type CommentLocation, type Discussion, type DiscussionEntry, type Draft, type DraftComment, type GithubReviewComment, type Severity, type Verdict } from "./draft";
import { createHash, randomUUID } from "node:crypto";
import { preferencesSchema, readPreferences, savedKnobs, unknownKnobs, type AgentExecution, type PreferencesRecord, type ReviewPreferences, type ReviewerNotesRecord } from "./preferences";
import type { AssessmentSummary, TurnSignals } from "../lib/turn";
import type { AssessmentItem, AssessmentRun, ReplyDraft } from "../lib/feedback";
import type { FeedbackThread, PrConversationItem } from "./github/types";
import { diffPositions, rangeProblem, type FilePositions } from "./review-positions";
import { reanchorIn } from "./reanchor";
import { renamedPaths } from "./patch";
import { receiptText } from "./post-receipts";
import { fileHashCache, type FileHashes } from "./file-views";
import { agentCommentStore, type AgentCommentStore } from "./learning";
import { importFormerInstall } from "./former-install";
import { sqliteSql, withoutNul, type Sql } from "./db/sql";
import type { AsyncStore } from "./store-queue";
import { summaryLine, withSummaryLine } from "../lib/move-to-summary";
import { localIdOf, reviewIdentity } from "../lib/review-identity";
import { NOT_PUSHED, notPushedView } from "../lib/push";
import { revisionOf } from "./review-revision";
import { assertSqliteLedger } from "./db/schema-guard";

export interface ReviewLifecycle {
  focusRun?: import("./focus-model").FocusRun;
  /** The latest review pass (src/review-pass.ts), independent of the reviewer's draft. */
  reviewPass?: import("./review-pass").ReviewPass;
  /** Earlier passes, newest last, that seed the next pass's merge thread. */
  reviewPasses?: import("./review-pass").ReviewPass[];
  /** Every pass's merge thread, kept hidden, newest last: what gives them their role and tools. */
  passThreads?: string[];
  prState?: "OPEN" | "CLOSED" | "MERGED";
  /** The PR's state as gh read it when the review last started or rebuilt, until the sync reads the PR. Only the sync writes prState. */
  startedPrState?: "OPEN" | "CLOSED" | "MERGED" | null;
  archivedAt?: number | null;
  /** Archived by the reviewer. GitHub sync owns archivedAt and never changes this. */
  userArchivedAt?: number | null;
  /** Pinned by the reviewer, into BB's Pinned group in the thread list, since this time. */
  pinnedAt?: number | null;
  /** The BB thread section the reviewer moved it to, or "threads" for BB's Threads group; null where it goes by itself. */
  sectionId?: string | null;
  /** The reviewer's own name for the review, shown in place of its PR's title or ref (lib/review-name.ts); null for none. */
  name?: string | null;
  /** The thread `bb review` last ran in for this review, since `sourceThreadAt`: where the change was made. Never one of this plugin's agents. */
  sourceThreadId?: string | null;
  sourceThreadAt?: number | null;
  /** The draft comments last sent to the source thread, each since when, and the thread's title then. Sending submits nothing. */
  sent?: { at: number; threadId: string; title: string | null; comments: Array<CommentLocation & { at: number; body?: string }> } | null;
  /**
   * The approval last sent to the source thread with no comments, and the review revision it approved. Sending comments
   * clears it, and so does another diff or head (storeOn's savePatch, saveReview and restoreGuide).
   */
  approvalSent?: { at: number; threadId: string; title: string | null; revision: string } | null;
  submittedVerdict?: Verdict | null;
  submittedAt?: number | null;
  submittedHeadSha?: string | null;
  reviewer?: string | null;
  latestHeadSha?: string;
  /** The PR's base branch as the sync last read it; `base` stays the one the guide was written against. */
  latestBase?: string;
  /** Why the last guide failed: its last rejection, or what stopped its writer. Cleared when a guide starts or is accepted. */
  guideError?: { at: number; text: string } | null;
  /** What GitHub says about whose turn it is. */
  signals?: TurnSignals | null;
  /** Snoozed until the author responds: hidden from Needs review until a newer signal. */
  snoozedAt?: number | null;
  /** Snooze until: hidden from Needs review until this time, or a newer signal. */
  snoozedUntil?: number | null;
  /** The assistant's latest check of your feedback. */
  assessment?: AssessmentSummary | null;
  /** The changed files the review's assistant read through Code Review Workspace, at `head`: a PR's head commit, or "diff:" and a local review's diff hash (src/agent-reads.ts). */
  agentReads?: { head: string; files: string[] } | null;
  /** The signal that last alerted Needs You, so one event alerts once. */
  notifiedSignal?: string | null;
  /** The head commit the automatic re-review or check last ran for. */
  autoRunHead?: string | null;
  /** The group the review was last in, so leaving Needs review clears its alert. */
  turnGroup?: "needs" | "waiting" | "reviewed" | "archive" | null;
  /** Where the review stood as the plugin last saw it, as other plugins read it (lib/review-status.ts), and since when. */
  standing?: import("../lib/review-status").Since | null;
  /** An alert waiting for its re-review to be prepared. */
  pendingAlert?: { signal: string; since: number } | null;
  /** The assistant is checking your feedback, since this time. */
  verifyingSince?: number | null;
  /** The running check is of the comments sent to fix too (Check fixes, the plugin's or your click's); no other check reads them. */
  verifyingFixes?: boolean | null;
  /** The feedback check's message while it waits in the assistant's queue; cleared once it dispatches, so its own turn ends the check. */
  verifyingMessageId?: string | null;
  /** When the automatic re-review or check last finished. */
  preparedAt?: number | null;
  /** Your latest review summaries, newest last, for the assistant. */
  reviewBodies?: Array<{ state: string; at: number; body: string }>;
  /**
   * The reviewer asked on the review summary. Their summary is open to the turn that carries the ask, on
   * this conversation thread (null until a new one is spawned): "sending" until the send returns,
   * "queued" while the message waits in the thread's queue as `queuedMessageId`, "running" once its
   * turn is under way, since `at`.
   */
  summaryAsk?: Ask | null;
  /**
   * The reviewer asked the assistant to dig deeper into this chapter (src/deep-dive.ts), until the turn that carries it
   * ends: the comments it added, and its report, so far.
   */
  deepDive?: { chapterId: string; ask: Ask; comments?: CommentLocation[]; report?: DeepDiveReport } | null;
  /** What the last Dig deeper on each chapter found, by the chapter's id, until you dig into it again. */
  deepDiveResults?: Record<string, DeepDiveResult>;
  /** The reviewer asked on draft comments: each opens the reviewer's comment there as summaryAsk opens the summary. */
  commentAsks?: Array<CommentLocation & { ask: Ask }>;
  /** When bb first read the PR's state. Earlier events don't alert or start work. */
  watchingSince?: number | null;
  /** Found on GitHub with a request for your review that you haven't been told about. */
  newRequest?: boolean | null;
  /** A turn from a passing state (feedback handled, looks ready) that holds until you act. */
  heldTurn?: { reason: import("../lib/turn").TurnReason; label: string; signal: string; at: number } | null;
  /** The GitHub id of the review submitted here, to recognize it once GitHub reports it. */
  submittedReviewId?: string | null;
  /** The head commit the assistant is checking. */
  verifyingHead?: string | null;
  /** The head commit when bb first read the PR; pushes before it are history. */
  watchedHead?: string | null;
  /** The turn signal whose re-review was prepared, or needed none. */
  preparedSignal?: string | null;
  /** When preparing a re-review was last tried, to retry a failed start now and then. */
  prepareTriedAt?: number | null;
  /** When checking the author's settled pushes was last tried, to retry a failed start now and then. */
  pushCheckTriedAt?: number | null;
  /** A guide a reload interrupted waits, since this time, for its writer's machine to reconnect (src/interrupted-guides.ts). */
  restartPending?: { since: number } | null;
  /** The PR's author is the GitHub account reading it. */
  ownPr?: boolean | null;
  /** How the PR's author is related to its repository, as GitHub last said (OWNER, MEMBER, …). Unset until read. */
  authorAssociation?: string | null;
  /** Who owns the fork the head branch is in, when that's neither the author nor you: they can push to it (lib/trust.ts). "" for a fork GitHub no longer shows; null for none. */
  foreignHeadOwner?: string | null;
  /** The head commit you started agents on (lib/trust.ts): runs that follow on it start with no click, whoever the author. */
  approvedHead?: string | null;
  /** When you started agents on approvedHead; an edit to the PR's text after it needs a new click (lib/trust.ts). */
  approvedAt?: number | null;
  /** When the PR's title or description was last edited, as GitHub last said; null for never. */
  prEditedAt?: number | null;
  /**
   * A run that didn't start on its own because the author isn't trusted, or (why "settings") Start agents on their own
   * is off, or (why "failed") it couldn't start, saying `error`, for the reviewer to start with one click.
   */
  skippedRun?: { run: "guide" | "review" | "check"; head: string | null; at: number; why?: "settings" | "failed"; error?: string } | null;
  /** Lines added and deleted, and files changed, as GitHub last said. */
  prSize?: { additions: number; deletions: number; files: number } | null;
  /** The PR's labels, requested teams (org/slug), and other reviewers, as GitHub last said, for the list's filters. */
  prLabels?: Array<{ name: string; color: string }>;
  prTeams?: string[];
  prReviewers?: string[];
  /** When GitHub last updated, merged, or closed the PR, as it last said; null for not merged or closed. */
  prUpdatedAt?: number | null;
  prMergedAt?: number | null;
  prClosedAt?: number | null;
  /** GitHub can't find the PR, or refuses access, since this time. */
  unreachable?: { since: number; reason: "not-found" | "forbidden" } | null;
  /** The open PR whose head is this PR's base branch, as GitHub last said; null for none. Unset until read. */
  stackParent?: { number: number; title: string; url: string } | null;
  /**
   * A local review of a folder and branch: kept as kind "ref" with no `cwd`, so 1.7.0 never runs git on it. It stays
   * once the review becomes a PR, for Not pushed yet.
   */
  feature?: FeatureReview | null;
  /** The thread a Send goes to: the thread that started the folder's review, or a fixer. Null for none yet. */
  mainThread?: MainThread | null;
  /** The threads that were the main thread before `mainThread`, oldest first, each with when it stopped (`until`). */
  implementers?: MainThread[];
  /**
   * Reports on review passes' findings (`bb review report <passId>:<n>`), by the finding's id, with the finding as it was:
   * the next pass's merge thread reads them, and a finding declined with a note is settled (src/review-pass.ts).
   */
  passReports?: Record<string, PassReport>;
  /** The Sends, oldest first: the last 20, and any a comment or a GitHub thread still names (setLifecycle drops the rest). */
  sends?: SendEntry[];
  /** On your own PR, the GitHub threads sent to a fixer, by the thread's id: the id and Send they went in, and the fixer's report. */
  threadSends?: Record<string, { id: string; sendN: number; claim?: Claim }>;
  /** The comments still out with the thread that fixes them, and how many it reported, as last counted (src/fix-tally.ts). */
  fixes?: FixTally | null;
  /** Who owns the fork the PR's head branch is in, as GitHub last said; null when it's in the PR's repo. Unset until read. */
  headFork?: string | null;
  /** On your own PR, others' review summaries and comments on the PR, as the sync last read them; null on others' PRs. */
  prConversation?: PrConversationItem[] | null;
  /**
   * What you marked Done for me, by the Comments list's id: hidden in BB, never changed on GitHub. `latest`, when the
   * newest message then was written: a newer one opens it again.
   */
  doneForMe?: Record<string, { at: number; latest: number | null }>;
  /** Fixers' branches whose folders bb removed: git keeps them in the repo at `path` on `machine`, and the review says how to delete each. */
  keptBranches?: Array<{ branch: string; machine: string | null; path?: string | null; at: number }>;
  /** A relayed approve, merge or close, waiting in Needs review for the reviewer's own click. Null for none. */
  readyToApprove?: ReadyToApprove | null;
  /** Let it push when done: a Send leaves out "Don't push until I say". Absent or false, it says it. */
  letPush?: boolean;
  /** The feedback items the agent's check deferred whose deferral the reviewer confirmed, by item id: when. Absent: none. */
  deferralsConfirmed?: Record<string, number>;
  /** Files the secrets filter keeps out of the diff that the reviewer chose to Include, by path. Absent: none. */
  includeHidden?: string[];
  /** Committed files that look like secrets whose warning the reviewer said Got it to, by path. Absent: none. */
  flaggedSeen?: string[];
  /** What the review agent did on GitHub or sent, oldest first: the last 100 (setLifecycle drops the rest). */
  activity?: ActivityEntry[];
  /**
   * The review agent chosen for this review as it was started, which its conversations start on in place of Settings'
   * (src/agent.ts getConversation). Absent or null: Settings' review agent, else the project's defaults.
   */
  reviewAgent?: Omit<AgentExecution, "permissionMode"> | null;
  /** Push (src/push.ts): the last one, from your click to GitHub, or a push no one asked for. Null once you said Got it. */
  push?: PushRun | null;
  /**
   * The review agent's PR draft, waiting in the Post form in its chat (src/review-agent-tools.ts open_pr): shown since
   * `at`, until the form times out at `until`. Null once it closes, posted or not.
   */
  prDraft?: { at: number; until: number } | null;
  /**
   * On your own PR, what Not pushed yet showed when you last opened it: the folder, and the PR's head it compared with.
   * Its files' revisions are kept beside the snapshots (lib/push.ts NOT_PUSHED): Push checks a fixer's commit against them.
   */
  notPushedSeen?: { environmentId: string; base: string; at: number } | null;
  /** The review's branch on GitHub as last read, to tell when it moves with no Push: its head, null for not there. */
  remoteHead?: { repo: string; head: string; sha: string | null; at: number } | null;
  /**
   * The local review became its branch's PR's (src/feature-review.ts becomePr): which, its id before (`from`), and how
   * many comments came with it, not on GitHub yet (`local`), and outside the PR's diff, kept on its older diff, of them
   * open, so in Needs you (`needsYou`). Null once you said Got it.
   */
  became?: { at: number; number: number; url: string; from: string; carried: number; local: number; outside: number; needsYou?: number; merged?: MergeNote } | null;
  /**
   * A PR found on the local review's branch that it didn't become: opened before it and not in its folder, from a branch
   * `head` that isn't the review's by name (FeatureReview.pushedAs), or GitHub didn't answer. `declined`: you said it
   * isn't this review's PR.
   */
  prPending?: { number: number; url: string; why: "older" | "branch" | "error"; head?: string; error?: string; at: number; declined?: true } | null;
  /**
   * The PR its branch has has a review of its own, `key`, with what of yours would move (src/merge.ts): the two merge on
   * your click. `intoPr`: that review began as another folder's, and this one goes into it.
   */
  prOffer?: { key: string; number: number; url: string; moves: MergeNote; intoPr?: true } | null;
  /**
   * Keep both, on the merge offer: the key of its PR's own review, which this folder's review keeps apart from. Neither
   * offers to merge again; this one stays local, and the PR's review stays the PR's.
   */
  mergeDeclined?: string | null;
  /** Merged into the review `mergedInto` (store.mergeReview), at `mergedAt`: archived, and its page opens that one. */
  mergedInto?: string;
  mergedAt?: number;
  /** The reviews merged into this one: each one's id then, as another name for this one, and its agent's conversation, kept apart. */
  mergedFrom?: Array<{ key: string; at: number; id: string; agentThreadId: string | null }>;
  /**
   * The review became its PR's, or another review was merged into it (`merged`, which says which), while its agent had
   * a conversation: told once, with the next message the review sends it or before the next answer of its review tools,
   * whichever comes first (src/agent.ts takePrNote). Null once told.
   */
  agentPrNote?: { number: number; url: string; from: string; merged?: string } | null;
  /** The folder's branch was renamed, `from` to `branch`, and the review followed it, under its key. Null once you said Got it. */
  followed?: { from: string; branch: string; at: number } | null;
  /** The branches the review followed its folder off, renamed or on your Follow, oldest first: its ids then still name it (src/targets.ts reviewNamed). */
  formerBranches?: string[];
}

/** What merging a review into another took from it (store.mergeReview), as its notices say: its comments, its summary, its Sends, and its verdict, when it differed from the one kept. */
export interface MergeNote { comments: number; summary: boolean; sends: number; verdict?: Verdict }

/**
 * A Push, as the review shows it. committing: the main thread was told to commit what you reviewed and report the
 * commit. mismatch: the commit isn't what you reviewed, or GitHub has commits the folder doesn't (`behind`); `warning`
 * says how, `files` which; it waits for Push anyway or Update first. pushing: the thread was told to push `sha`. pushed:
 * GitHub has it. flagged: GitHub has `remote` instead after the push ("differs"), the branch moved with no Push
 * ("unrequested"), or the main thread stopped before it pushed ("stopped", `why`).
 */
export interface PushRun {
  state: "committing" | "mismatch" | "pushing" | "pushed" | "flagged";
  at: number;
  /** The thread told to commit and push: the main thread. */
  threadId: string;
  /** Where it goes on GitHub: the repo, and the branch. */
  repo: string;
  head: string;
  /** The commit, once checked, by its full SHA: the one pushed. A commit the check couldn't place has none. */
  sha?: string;
  warning?: string;
  files?: string[];
  /** mismatch: secret-looking files the review hid that the push would take to GitHub. */
  secrets?: string[];
  /** mismatch: GitHub has commits the folder doesn't, so a push without force may be refused. */
  behind?: true;
  /** You chose Push anyway past `behind`: it isn't asked again for this Push. */
  pastBehind?: true;
  /** mismatch: someone else's PR, whose review a folder of yours joined: the push goes to their branch. */
  theirs?: true;
  /** You chose Push anyway past `theirs`: it isn't asked again for this Push. */
  pastTheirs?: true;
  flag?: "differs" | "unrequested" | "stopped";
  /** GitHub's head of the branch when flagged; null for no such branch. */
  remote?: string | null;
  /** unrequested: on your PR with a fixer, which may have pushed it, as its brief lets it when you say so in its chat. */
  fixer?: true;
  /** stopped: how the main thread did. */
  why?: "failed" | "archived" | "deleted";
  /**
   * Push and open PR: once it lands, the review agent drafts the PR (src/open-pr.ts draftPr); "asked" once it was asked,
   * "failed" when it couldn't be, and why in `openPrError`, until Open PR asks it.
   */
  thenOpenPr?: true | "asked" | "failed";
  openPrError?: string;
}

/** A local review's folder and branch. */
export interface FeatureReview {
  /** bb's environment for the folder: with `branch`, the review's key. */
  environmentId: string;
  /** The machine the folder is on, and its name as the review shows it ("MaxBook"). */
  hostId: string;
  machine: string;
  /** The folder's path on that machine. */
  path: string;
  branch: string;
  /** What the diff is against: the PR's base, else `chosenBase`, else the base the branch left last (src/env-diff.ts). */
  baseRef: string;
  /** The base you chose (`bb review --base`, Diff options' Base): the diff's unless the branch has a PR. Absent: automatic. */
  chosenBase?: string;
  /** The commit where the branch left `baseRef` when the stored diff was read (src/env-diff.ts): file reads take the diff's old side there. */
  mergeBaseRef?: string;
  /** Where `baseRef` came from at the last read: the branch's PR, the base you chose, or the automatic one. */
  baseFrom?: "pr" | "chosen" | "automatic";
  /** Why the last read isn't against the base it names, as when that base is gone from the folder: what it shows instead. Null for none. */
  baseNotice?: string | null;
  /** The commits the branch has since it left the base, at the last read (src/env-diff.ts); null when bb couldn't say. */
  baseCommits?: number | null;
  /** What the last read diffed against when it isn't `baseRef`, as the commit a gone base left: the base chip says it. */
  baseUsed?: string | null;
  /**
   * The folder was on a detached HEAD, as a jj checkout always is: `branch` is the branch at its HEAD then, else
   * "@detached", the folder itself. The review reads the folder while it's detached, whatever its HEAD.
   */
  detached?: boolean;
  /** The project's GitHub repo, owner/name, from its remote; null without one. The review's own `repo` means it's of a PR. */
  repo: string | null;
  /** The branch the folder is on instead of `branch`: the review is paused until it's back. */
  pausedOn?: string | null;
  /** bb removed the folder. A review that became a PR goes on, and its next Send starts a fresh thread. */
  folderGone?: boolean;
  /**
   * The folder's own branch when it isn't `branch`: a fresh thread's new worktree, made from `branch` once the folder it
   * was on was removed, which the review then reads. `branch` stays what the review pushes to.
   */
  workBranch?: string;
  /**
   * 1.8.0: the key of the review its branch's PR already had when the PR was found, which this one linked to. Read once
   * (src/feature-review.ts checkFeature): the two merge, or this one offers to (`prOffer`). Never written again.
   */
  prReview?: string;
  /** The branch's name on GitHub, its PR's head, when it isn't `branch`: pushed as HEAD:feat/nice, or renamed. */
  remoteBranch?: string;
  /**
   * A local review's branch as a thread in its folder last pushed it under another name (src/pr-watch.ts): `git push
   * origin HEAD:feat/nice`, `gh pr create --head feat/nice`. A PR from it becomes the review's on its own, as one from
   * `branch` does; one from any other branch waits for your click (src/feature-review.ts becomePr).
   */
  pushedAs?: string;
  /** The folder's head commit as last read on `branch`: a branch it's on now that has it may be `branch` renamed. */
  headSha?: string;
  /**
   * When the folder joined its PR's review, which was there before it (src/feature-review.ts joinPrReview): a thread
   * on the PR's branch asked to review its changes. Such a folder doesn't make the change yours; the PR says whose it
   * is. Absent for a review that began as the folder's.
   */
  joinedAt?: number;
  /** How many files changed in the folder since the review read it, as last checked; null for none or not checked. */
  changedFiles?: number | null;
  /**
   * The diff shown is newer than its guide: your Update read the folder again ("update"), Include or Keep out changed
   * which files it shows ("include"), a PR's review moved to the PR's head as your Push landed ("push"), or the review
   * became its PR's, whose diff isn't the local changes the guide was written for ("pr"). Null once a new guide is accepted.
   */
  guideOlderThanDiff?: "update" | "include" | "push" | "pr" | null;
}

/** A report on a review pass's finding: what the implementer did, and the finding it's on. */
export interface PassReport {
  outcome: "done" | "declined"; note?: string; commit?: string; threadId: string | null; at: number; file?: string; line?: number; body: string; source: "focus" | "agent" | "draft";
  /** The pass's head and diff hash, the code the finding was on: the next pass checks whether its lines changed since. Absent on the first reports. */
  head?: string | null; diffHash?: string;
}

/** A thread that fixes the review's comments. */
export interface MainThread {
  threadId: string;
  /** Its folder; null while a fresh thread's is still being made, filled in once it's read. */
  environmentId: string | null;
  /** adopted: a thread already working in the folder; fresh: one a Send started; forked: a fork of your PR's original thread. */
  origin: "adopted" | "fresh" | "forked";
  since: number;
  /** A fixer's own branch, recorded when it's spawned, which outlives its folder: Branch kept names it once that's gone. */
  branch?: string;
  /**
   * A fixer the plugin started for a PR, fresh or forked, at its head commit `sha`, recorded as it's made: what makes it
   * one (lib/fixer.ts), never its branch, which BB says only later.
   */
  fixer?: { sha: string; at: number };
  /** Who made it the main thread: bare `bb review` in its folder, the page's picker or Send, `bb review thread`, or the review agent. Absent on records made before it was kept. */
  setBy?: "bb review" | "picker" | "cli" | "agent";
  /** What it was told to do when the plugin started it, if it was given a brief. */
  brief?: string;
  /** The agent it was started with, when one was chosen (Implementation agent, or the call's own); absent for the project's defaults. */
  execution?: { hostId?: string; providerId: string; model: string; reasoningLevel: string };
  /** On `implementers`: when it stopped being the main thread. Absent on records made before it was kept. */
  until?: number;
}

/** One Send or Send now. The diff it was sent at is kept as the snapshot `send:<n>`. */
export interface SendEntry {
  /** 1 for the review's first Send, then counting up. */
  n: number;
  at: number;
  /** The thread it went to. */
  threadId: string;
  /** The ids of the comments it carried, draft comments' and GitHub threads'. */
  ids: string[];
  /** "You do it": the exact unified diff the review agent wrote for the comment it carried, for the thread to apply as written. */
  patch?: string;
  /** The message that carries it while it waits in the thread's queue, as BB names it; absent once the thread takes it. */
  queued?: string;
  /**
   * When it became Ready to re-review: its thread ran `bb review ready`, or reported the last comment out (src/reports.ts).
   */
  readyAt?: number;
  /**
   * Who ran `bb review ready` for it: the main thread or a thread under it, another thread (by its title then), or a
   * shell outside any thread. Absent when its last comment's report made it ready.
   */
  readyBy?: { from: "main" | "thread" | "shell"; title?: string };
  /**
   * Its thread stopped before it was ready: went idle or failed, which alone never means done, or was archived or
   * deleted, which leaves the rest to you. Cleared when it works again.
   */
  stopped?: { at: number; why: "idle" | "failed" | "archived" | "deleted" };
  /** When the Check fixes the plugin starts on its own, once it's ready, started for this Send: once per Send. Your clicks check any time. */
  checkedAt?: number;
  /** It let the thread push when done (Let it push when done), so a push after it was asked for. */
  letPush?: true;
  /** Its Let it push no longer covers a move on GitHub: read once after it was ready or stopped (src/push.ts judge). */
  coverClosed?: true;
}

/**
 * What a local review's diff was read with, kept beside its snapshot, at the same head: the diff's own, or `send:<n>`
 * for a Send's. saveSnapshotFiles keeps it out of the lifecycle that every read of the review carries.
 */
export interface SnapshotFiles {
  /** Each file's revision in the diff, by path, as bb's diff gave it: Push and Since your last Send compare them. */
  revisions: Record<string, string>;
  /** The files the secrets filter kept out of the patch, and why. */
  hidden: Array<{ path: string; reason: "secret" | "binary" | "large" }>;
}

/**
 * A review's comments out with the thread that fixes them: how many, how many it reported, and how many a check found
 * it did without a report (`inferred`); and how many the review agent checked against their Send, `fixed` of them.
 */
export interface FixTally { sent: number; reported: number; inferred: number; checked: number; fixed: number }

/** Whose message a review agent's turn carries: yours typed in the review, one of your other threads', or none, as the plugin's own. */
export type Asking = "direct" | "relayed" | "unattended";

/** A relayed approve, merge or close, as Ready to approve shows it, to post on one click. */
export interface ReadyToApprove {
  action: "approve" | "merge" | "close";
  /** The review's verdict, for approve; null for merge and close. */
  verdict: Verdict | null;
  /** The summary or comment it posts, exactly as the row shows it. */
  body: string;
  /** The inline comments it posts too: none unless the relay named them. */
  comments: GithubReviewComment[];
  /** The head it was asked on. A live head that differs holds it. */
  headSha: string;
  /** For merge: how, as asked. */
  merge?: { method: "merge" | "squash" | "rebase"; auto: boolean; deleteBranch: boolean };
  /** The preview token of exactly this. */
  token: string;
  /** The thread that relayed it, and its title then; null for a shell outside any thread. */
  from: string | null;
  fromTitle?: string;
  at: number;
}

/** Something the review agent did, as the review lists it. */
export interface ActivityEntry {
  at: number;
  /** What it did: "Posted a reply on api.ts:88". */
  text: string;
  asking: Asking;
  /** The thread that relayed the ask, and its title then. */
  from?: string | null;
  fromTitle?: string;
  /** What it posted, on GitHub. */
  url?: string;
}

/** The turn of the reviewer's ask on the summary or a draft comment (src/asks.ts). */
export type Ask = { threadId: string | null; state: "sending" | "queued" | "running"; queuedMessageId?: string; at: number };

/** The review agent's report on a Dig deeper: one line overall, and a verdict on each of the chapter's What to verify, in order. */
export interface DeepDiveReport {
  summary: string;
  checks: Array<{ verdict: "holds" | "problem" | "unverified"; note: string }>;
}

/**
 * A Dig deeper that ended, on the chapter titled `title`: when, the comments it added, and its report, if it made one.
 * `failed`: the agent's turn failed before it finished.
 */
export interface DeepDiveResult { at: number; title: string; comments: CommentLocation[]; report?: DeepDiveReport; failed?: true }

export interface ReviewMeta extends ReviewLifecycle {
  targetKey: string;
  kind: "pr" | "ref";
  number?: number;
  repo?: string;
  title?: string;
  author?: string;
  base?: string;
  head?: string;
  gitRef?: string;
  url?: string;
  /** tracked: found on GitHub, with no guide yet. */
  status: "generating" | "ready" | "error" | "tracked";
  createdAt: number;
  projectId?: string;
  headSha?: string;
  cwd?: string;
}

/** A named set of All reviews' filters, each filter as the panel sent it (lib/review-filters.ts reads them). */
export interface FilterViewRecord { id: string; name: string; filters: unknown[] }

export interface FileView {
  file: string;
  hash: string;
  viewedAt: number;
}

/** A chapter's reading: how long it showed in a window in view, and when you said its quick read was fine, if you did. */
export interface ChapterRead {
  chapterId: string;
  openMs: number;
  fineAt: number | null;
}

export interface AgentMessageContext {
  file?: string;
  startLine?: number;
  endLine?: number;
  /** Which column a line range was picked on (new vs old file). */
  side?: "additions" | "deletions";
  code?: string;
  chapterId?: string;
}

export interface AgentMessage {
  id: number;
  role: "user" | "assistant";
  text: string;
  context: AgentMessageContext | null;
  createdAt: number;
}

export interface Store extends AgentCommentStore {
  getPreferences(): Promise<PreferencesRecord>;
  savePreferences(preferences: ReviewPreferences, revision: number): Promise<PreferencesRecord>;
  listFocusThreads(): Promise<import("./focus-model").FocusThread[]>;
  recordFocusThread(thread: import("./focus-model").FocusThread): Promise<void>;
  focusFindings(targetKey: string, runId: string): Promise<import("./focus-model").FocusFinding[]>;
  saveFocusFinding(finding: import("./focus-model").FocusFinding): Promise<void>;
  clearFocusFindings(targetKey: string): Promise<void>;
  getReviewerNotes(targetKey: string): Promise<ReviewerNotesRecord>;
  saveReviewerNotes(targetKey: string, body: string, revision: number): Promise<ReviewerNotesRecord>;
  saveReview(meta: ReviewMeta): Promise<void>;
  getReview(targetKey: string): Promise<ReviewMeta | null>;
  listReviews(): Promise<ReviewMeta[]>;
  setStatus(targetKey: string, status: ReviewMeta["status"]): Promise<void>;
  /** Merge `state` into the review's lifecycle. `sends` and `activity` given are cut to what a review keeps of them. */
  setLifecycle(targetKey: string, state: ReviewLifecycle): Promise<void>;
  /** Context for the assistant's automatic review, from `bb review --context`. */
  getReviewContext(targetKey: string): Promise<string | null>;
  /** null removes it. */
  setReviewContext(targetKey: string, text: string | null): Promise<void>;
  /** Remove the review and everything stored for it. */
  deleteReview(targetKey: string): Promise<void>;
  /**
   * Run `fn` on this Store in one transaction, rolled back if it throws. `fn` gets the Store itself, not the queue's:
   * called on a block's tx, the whole of it is one of the block's calls. `fn` must use only the store it's given: the
   * queue's would wait on the block `fn` runs in.
   */
  transaction<T>(fn: (store: Store) => Promise<T>): Promise<T>;
  /**
   * Merge review `from` into `into`, in one transaction: its comments follow their lines onto `into`'s diff, its Sends
   * number on after `into`'s, and its summary, notes, viewed marks and what it knows of the PR join `into`'s; its
   * agent's conversation becomes `into`'s when `into` has none (`adopted`), with the review agent picked for it. `from`
   * is left archived and empty, but for the tracked comments `into` couldn't take, pointing at `into`. Returns what it
   * took; null, changing nothing, when either was merged into a review already.
   */
  mergeReview(from: string, into: string): Promise<{ moved: MergeNote; adopted: boolean } | null>;
  savePatch(targetKey: string, patch: string): Promise<void>;
  patch(targetKey: string): Promise<string>;
  /** Whether the review has a diff stored; pruneOldDiffs drops it. */
  hasPatch(targetKey: string): Promise<boolean>;
  /** Forget the review's diff and any guide kept for a rebuild, to read the diff again when it's opened. */
  dropPatch(targetKey: string): Promise<void>;
  /** SHA-256 of the stored patch, kept since it was saved. */
  patchHash(targetKey: string): Promise<string>;
  /** The stored patch's commentable lines by file, parsed once per patch. Read-only. */
  diffPositions(targetKey: string): Promise<Map<string, FilePositions>>;
  /** The stored patch's file hashes, each taken once per patch. */
  fileHashes(targetKey: string): Promise<FileHashes>;
  saveGuide(targetKey: string, guide: Guide): Promise<void>;
  getGuide(targetKey: string): Promise<Guide | null>;
  beginGeneration(targetKey: string): Promise<string>;
  /** Keep the current guide and diff, to put back if regenerating them fails. */
  backupGuide(targetKey: string): Promise<void>;
  /** Put the kept guide and diff back. False when there's nothing kept. */
  restoreGuide(targetKey: string): Promise<boolean>;
  /** The head commit of the guide kept by backupGuide, if any. */
  guideBackupHead(targetKey: string): Promise<string | null>;
  dropGuideBackup(targetKey: string): Promise<void>;
  isCurrentGeneration(targetKey: string, generationId: string): Promise<boolean>;
  /** Record the hidden thread writing a generation's guide, to stop it if the plugin reloads first. */
  setGenerationWorker(targetKey: string, generationId: string, workerId: string): Promise<void>;
  /** The review whose current generation's guide this thread writes, if any. */
  generationOf(workerId: string): Promise<string | null>;
  /** The hidden thread writing the review's current generation's guide, if one was recorded. */
  generationWorker(targetKey: string): Promise<string | null>;
  /** Every generation's recorded worker, by review: what generationOf answers, for src/configure-view.ts. */
  listGenerationWorkers(): Promise<Array<{ targetKey: string; workerId: string }>>;
  /** End the generations a reload interrupted, putting back their previous guides. Returns them, with their workers. */
  interruptGenerations(): Promise<Array<{ targetKey: string; workerId: string | null }>>;
  /** interruptGenerations for one review, still generating with no run to finish it. False when it isn't generating. */
  interruptGeneration(targetKey: string): Promise<boolean>;
  getDraft(targetKey: string): Promise<Draft>;
  /**
   * Save the comment at its place. Its id, state, Send, claim and editedBy stay the comment's there (none for a new one),
   * whatever `c` says, as only trackComments sets them. A change to its text or lines opens a sent comment again, to go
   * with the next Send, and clears editedBy.
   */
  upsertDraftComment(targetKey: string, c: DraftComment): Promise<Draft>;
  /**
   * Change only a comment's text, with `severity` its severity, and with `evidence` how the agent checked it (null
   * for none of either), and with `introduced` whether the PR introduced it, keeping who added it and the diff it was
   * drafted against. A change to its text opens a sent comment again and clears editedBy. Null when there's no comment there.
   */
  editDraftComment(targetKey: string, at: CommentLocation, body: string, severity?: Severity | null, evidence?: string | null, introduced?: boolean): Promise<Draft | null>;
  /** Null when there's no comment there. */
  deleteDraftComment(targetKey: string, at: CommentLocation): Promise<Draft | null>;
  /**
   * Set the server's own fields of the comments at each `at`, which only this changes: their id, state, Send, claim and
   * editedBy, and nothing else. A field given as undefined is cleared. A comment no longer there is skipped. It takes
   * any state: resolved and dismissed only ever come from the reviewer's click, which its callers keep to.
   */
  trackComments(targetKey: string, changes: ReadonlyArray<CommentTracking & { at: CommentLocation }>): Promise<Draft>;
  /** The reviewer picks a verdict. With body, they also write the summary. */
  setVerdict(targetKey: string, verdict: Verdict, body?: string): Promise<Draft>;
  /** Change the summary and its verdicts. A field given as undefined is cleared. */
  updateSummary(targetKey: string, change: SummaryChange): Promise<Draft>;
  staleDraftComments(targetKey: string): Promise<DraftComment[]>;
  /**
   * Take a submitted review's comments out of the draft, and its summary and verdict unless `keepSummary`. Returns how
   * many comments it took, and whether it took the summary and verdict.
   */
  clearSubmittedDraft(draft: Draft, keepSummary?: boolean): Promise<{ comments: number; summary: boolean }>;
  // Discussions with the review assistant at lines of the diff.
  listDiscussions(targetKey: string): Promise<Discussion[]>;
  /** The reviews with a discussion waiting on the assistant, and when the reviewer last wrote in one: 0 for unknown. */
  listWaitingDiscussions(): Promise<Array<{ targetKey: string; askedAt: number }>>;
  /** A reviewer's message waits for the assistant; the assistant's answers it. */
  addDiscussionMessage(targetKey: string, at: CommentLocation, author: DiscussionEntry["author"], body: string, startLine?: number): Promise<void>;
  /**
   * Record an agent's change to the draft comment or summary at a discussion, which answers it:
   * `body`, the text it left, and `previous`, what was there before, to undo it.
   */
  noteDiscussionChange(targetKey: string, at: CommentLocation, kind: "added" | "edited" | "removed", change?: { body: string; previous: PreviousState }): Promise<void>;
  /** The latest entry at a discussion, when it's an agent's change that recorded what came before. */
  lastDiscussionChange(targetKey: string, at: CommentLocation): Promise<{ kind: "added" | "edited" | "removed"; body: string; previous: PreviousState } | null>;
  /** Record that the reviewer undid the agent's latest change there. */
  noteDiscussionRestored(targetKey: string, at: CommentLocation): Promise<void>;
  deleteDiscussion(targetKey: string, at: CommentLocation): Promise<void>;
  clearDiscussions(targetKey: string): Promise<void>;
  /** Stop waiting for answers, for example once the assistant finishes. False when none were waiting. */
  stopWaiting(targetKey: string): Promise<boolean>;
  // Per-file "Viewed" state.
  getFileViews(targetKey: string): Promise<FileView[]>;
  /** `viewedAt`, when Undo puts back a view as it was; otherwise now. */
  setFileViewed(targetKey: string, file: string, hash: string, viewedAt?: number): Promise<void>;
  unsetFileViewed(targetKey: string, file: string): Promise<void>;
  // How long each of the guide's chapters showed, and when its quick read was said to be fine (lib/chapter-reads.ts).
  getChapterReads(targetKey: string): Promise<ChapterRead[]>;
  /** Adds `ms` to the time the chapter showed, and returns its total. */
  addChapterOpenTime(targetKey: string, chapterId: string, ms: number): Promise<number>;
  /** You said the chapter's quick read is fine, now; returns when. */
  setChapterFine(targetKey: string, chapterId: string): Promise<number>;
  // Legacy review-agent worker and plugin-stored chat log, read-only since
  // conversations moved into bb threads.
  getAgentThread(targetKey: string): Promise<string | null>;
  clearAgentThread(targetKey: string): Promise<void>;
  listAgentMessages(targetKey: string): Promise<AgentMessage[]>;
  clearAgentMessages(targetKey: string): Promise<void>;
  // The hidden bb thread behind a review's assistant chat.
  getAssistantThread(targetKey: string): Promise<string | null>;
  setAssistantThread(targetKey: string, threadId: string): Promise<void>;
  clearAssistantThread(targetKey: string): Promise<void>;
  listAssistantThreads(): Promise<Array<{ targetKey: string; threadId: string }>>;
  // The PR's diff at commits you reviewed or the sync read, for "since your review".
  saveSnapshot(targetKey: string, headSha: string, patch: string): Promise<void>;
  getSnapshot(targetKey: string, headSha: string): Promise<string | null>;
  /** Keep only these heads' snapshots, and the files saved with each. */
  pruneSnapshots(targetKey: string, keep: readonly string[]): Promise<void>;
  /** Keep the revisions and hidden files of the diff at `head`, beside its snapshot. */
  saveSnapshotFiles(targetKey: string, head: string, files: SnapshotFiles): Promise<void>;
  /** Null when none were saved. */
  getSnapshotFiles(targetKey: string, head: string): Promise<SnapshotFiles | null>;
  // Your review threads on the PR, as last read from GitHub.
  /** Returns whether the threads changed: the first read always does. */
  saveFeedbackThreads(targetKey: string, threads: FeedbackThread[], prUpdatedAt: number | null): Promise<boolean>;
  listFeedbackThreads(targetKey: string): Promise<Array<FeedbackThread & { resolvedSeenAt: number | null }>>;
  feedbackFetched(targetKey: string): Promise<{ fetchedAt: number; prUpdatedAt: number | null } | null>;
  /** Forget when every review's threads were read, so they're read again (after a GitHub account switch). */
  clearFeedbackFetches(): Promise<void>;
  // The assistant's check of your feedback, per head commit.
  saveAssessmentItems(targetKey: string, headSha: string, items: AssessmentItem[]): Promise<void>;
  saveAssessmentRun(targetKey: string, run: AssessmentRun): Promise<void>;
  getAssessment(targetKey: string, headSha: string): Promise<{ items: AssessmentItem[]; run: AssessmentRun | null }>;
  /** The latest run for any head. */
  latestAssessmentRun(targetKey: string): Promise<AssessmentRun | null>;
  // Replies to your threads, drafted here and posted only when you send them.
  setReplyDraft(targetKey: string, threadId: string, body: string, author: ReplyDraft["author"]): Promise<void>;
  listReplyDrafts(targetKey: string): Promise<Map<string, ReplyDraft>>;
  deleteReplyDraft(targetKey: string, threadId: string): Promise<void>;
  // PRs you deleted from the list, which discovery mustn't add back.
  ignoreDiscovery(targetKey: string): Promise<void>;
  unignoreDiscovery(targetKey: string): Promise<void>;
  isDiscoveryIgnored(targetKey: string): Promise<boolean>;
  // Saved views of All reviews' filters, oldest first.
  listFilterViews(): Promise<FilterViewRecord[]>;
  /** Add the view, or rename it or change its filters in its place. */
  saveFilterView(view: FilterViewRecord): Promise<void>;
  deleteFilterView(id: string): Promise<void>;
  /** The text a draft comment's line, or with "start" its range's first line, had when it was drafted. */
  draftCommentCode(targetKey: string, at: CommentLocation, end?: "start" | "line"): Promise<string | undefined>;
  /**
   * Mark draft comments as drafted against the current diff, each at a possibly new line, all at once: a LOCAL one,
   * or one given `side` LOCAL, against what Not pushed yet showed last; one given `side` RIGHT against the review's.
   * A comment whose new place another comment ends up on stays where it was, drafted against the older diff.
   */
  rebaseDraftComments(targetKey: string, placements: ReadonlyArray<Placement>): Promise<void>;
}

/** A comment's fields only the server sets, as trackComments changes them. */
export type CommentTracking = Partial<Pick<DraftComment, typeof TRACKING[number]>>;
const TRACKING = ["id", "state", "sendN", "claim", "editedBy"] as const;

/** A summary change: any of these fields, where undefined clears it. */
export type SummaryChange = Partial<Pick<Draft, "verdict" | "body" | "bodyAuthor" | "suggestedVerdict" | "written" | "verdictChosen" | "unchecked" | "unseen">>;

/** What a comment or the summary was before an agent changed it; null when there was none. */
/**
 * What a comment or the summary was before an agent changed it; null when there was none. For a summary
 * change that suggested a verdict, `suggested` is that verdict and `suggestedVerdict` the one before (null for none).
 * For a comment's edit, `startCode` is the code its first line was drafted on.
 */
export type PreviousState = { body: string; focus?: string; author?: "agent"; severity?: Severity; evidence?: string; introduced?: false; chapterId?: string; startLine?: number; startSide?: "LEFT" | "RIGHT"; startCode?: string; relined?: true; written?: Draft["written"]; suggestedVerdict?: Verdict | null; suggested?: Verdict } | null;

/**
 * The statements bb.storage.migrate applies to the plugin's SQLite database, each at its index for good, and mirrored
 * by src/db/pg-migrations.ts. _bb_migrations records each one's SHA-256, so its text stays as it is, indentation and all.
 */
export const SQLITE_MIGRATIONS: readonly string[] = [
    `CREATE TABLE IF NOT EXISTS reviews (
      target_key TEXT PRIMARY KEY, kind TEXT NOT NULL, number INTEGER, repo TEXT,
      title TEXT, author TEXT, base TEXT, head TEXT, git_ref TEXT, url TEXT,
      status TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS patches (target_key TEXT PRIMARY KEY, patch TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS guides (target_key TEXT PRIMARY KEY, guide TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS drafts (target_key TEXT PRIMARY KEY, verdict TEXT NOT NULL, body TEXT NOT NULL, comments TEXT NOT NULL)`,
    `ALTER TABLE reviews ADD COLUMN project_id TEXT`,
    `ALTER TABLE reviews ADD COLUMN head_sha TEXT`,
    `ALTER TABLE reviews ADD COLUMN cwd TEXT`,
    `CREATE TABLE IF NOT EXISTS file_views (
      target_key TEXT NOT NULL, file TEXT NOT NULL,
      hash TEXT NOT NULL, viewed_at INTEGER NOT NULL,
      PRIMARY KEY (target_key, file))`,
    `CREATE TABLE IF NOT EXISTS agent_threads (
      target_key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS agent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, target_key TEXT NOT NULL,
      role TEXT NOT NULL, text TEXT NOT NULL, context TEXT, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS generations (target_key TEXT PRIMARY KEY, generation_id TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS draft_comment_revisions (
      target_key TEXT NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, side TEXT NOT NULL,
      patch_hash TEXT NOT NULL, PRIMARY KEY (target_key, file, line, side))`,
    `CREATE TABLE IF NOT EXISTS review_lifecycle (target_key TEXT PRIMARY KEY, state TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS review_preferences (id INTEGER PRIMARY KEY CHECK (id=1), value TEXT NOT NULL, revision INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS reviewer_notes (target_key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS assistant_threads (target_key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS review_context (target_key TEXT PRIMARY KEY, text TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS discussion_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, target_key TEXT NOT NULL,
      file TEXT NOT NULL, line INTEGER NOT NULL, side TEXT NOT NULL,
      author TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, start_line INTEGER, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS discussion_waits (
      target_key TEXT NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, side TEXT NOT NULL,
      PRIMARY KEY (target_key, file, line, side))`,
    `CREATE TABLE IF NOT EXISTS review_snapshots (
      target_key TEXT NOT NULL, head_sha TEXT NOT NULL, patch TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (target_key, head_sha))`,
    `CREATE TABLE IF NOT EXISTS feedback_threads (
      target_key TEXT NOT NULL, thread_id TEXT NOT NULL, data TEXT NOT NULL, resolved_seen_at INTEGER,
      PRIMARY KEY (target_key, thread_id))`,
    `CREATE TABLE IF NOT EXISTS feedback_fetches (target_key TEXT PRIMARY KEY, fetched_at INTEGER NOT NULL, pr_updated_at INTEGER)`,
    `CREATE TABLE IF NOT EXISTS assessment_items (
      target_key TEXT NOT NULL, head_sha TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (target_key, head_sha, item_id))`,
    `CREATE TABLE IF NOT EXISTS assessment_runs (
      target_key TEXT NOT NULL, head_sha TEXT NOT NULL, data TEXT NOT NULL, assessed_at INTEGER NOT NULL,
      PRIMARY KEY (target_key, head_sha))`,
    `CREATE TABLE IF NOT EXISTS reply_drafts (
      target_key TEXT NOT NULL, thread_id TEXT NOT NULL, body TEXT NOT NULL, author TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (target_key, thread_id))`,
    `CREATE TABLE IF NOT EXISTS discovery_ignores (target_key TEXT PRIMARY KEY, ignored_at INTEGER NOT NULL)`,
    `ALTER TABLE draft_comment_revisions ADD COLUMN code TEXT`,
    `CREATE TABLE IF NOT EXISTS guide_backups (target_key TEXT PRIMARY KEY, data TEXT NOT NULL)`,
    // Who wrote the summary, and the verdicts around it (Draft's bodyAuthor, suggestedVerdict, written, verdictChosen).
    `ALTER TABLE drafts ADD COLUMN meta TEXT`,
    // Before an agent's change, the comment or summary it replaced, as JSON.
    `ALTER TABLE discussion_entries ADD COLUMN previous TEXT`,
    `ALTER TABLE generations ADD COLUMN worker_id TEXT`,
    // SHA-256 of the patch, so a click doesn't read and hash the whole patch for it.
    `ALTER TABLE patches ADD COLUMN hash TEXT`,
    // A range comment's first line's text when it was drafted.
    `ALTER TABLE draft_comment_revisions ADD COLUMN start_code TEXT`,
    // The reviewer's removals and edits of agents' draft comments (src/learning.ts), and their outcomes once submitted.
    `CREATE TABLE IF NOT EXISTS agent_comment_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, target_key TEXT NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, side TEXT NOT NULL,
      kind TEXT NOT NULL, code TEXT, body TEXT NOT NULL, removed TEXT, at INTEGER NOT NULL, recorded INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS agent_comment_outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, file TEXT NOT NULL, outcome TEXT NOT NULL, body TEXT NOT NULL, edited TEXT, at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS discussion_entries_location ON discussion_entries (target_key, file, line, side)`,
    // Settings knobs as JSON, kept out of value so an older release's strict read of value still parses.
    `ALTER TABLE review_preferences ADD COLUMN knobs TEXT`,
    // Why the reviewer removed an agent's comment, and their line about it, as JSON (lib/removal-reasons.ts).
    `ALTER TABLE agent_comment_changes ADD COLUMN reason TEXT`,
    // Saved views of All reviews' filters (lib/review-filters.ts), their filters as JSON.
    `CREATE TABLE IF NOT EXISTS filter_views (id TEXT PRIMARY KEY, name TEXT NOT NULL, filters TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    // How long each of a guide's chapters showed in a window in view, and when the reviewer said its quick read was fine
    // (lib/chapter-reads.ts).
    `CREATE TABLE IF NOT EXISTS chapter_reads (
      target_key TEXT NOT NULL, chapter_id TEXT NOT NULL, open_ms INTEGER NOT NULL, fine_at INTEGER,
      PRIMARY KEY (target_key, chapter_id))`,
    `CREATE TABLE IF NOT EXISTS focus_threads (
      thread_id TEXT PRIMARY KEY, target_key TEXT NOT NULL, run_id TEXT NOT NULL, focus_id TEXT NOT NULL,
      label TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS focus_findings (
      target_key TEXT NOT NULL, run_id TEXT NOT NULL, id TEXT NOT NULL, focus_id TEXT NOT NULL, label TEXT NOT NULL,
      file TEXT NOT NULL, line INTEGER NOT NULL, side TEXT NOT NULL, start_line INTEGER, start_side TEXT,
      severity TEXT NOT NULL, body TEXT NOT NULL, evidence TEXT NOT NULL, introduced INTEGER,
      status TEXT NOT NULL, reason TEXT, note TEXT, draft_file TEXT, draft_line INTEGER, draft_side TEXT, decided_at INTEGER,
      PRIMARY KEY (target_key, run_id, id))`,
    // Separate from value so older builds' settings saves leave it intact.
    `ALTER TABLE review_preferences ADD COLUMN focuses TEXT`,
];

/** The plugin's SQLite database, a former install brought in and SQLITE_MIGRATIONS applied, as the Store opens it. */
export function migrateSqlite(bb: BbPluginApi) {
  const db = bb.storage.database();
  assertSqliteLedger(db, SQLITE_MIGRATIONS);
  importFormerInstall(bb, db, () => assertSqliteLedger(db, SQLITE_MIGRATIONS, "former"));
  bb.storage.migrate(db, [...SQLITE_MIGRATIONS]);
  return db;
}

export function createStore(bb: BbPluginApi): Store {
  return storeOn(sqliteSql(migrateSqlite(bb)));
}

/** The Store over `sql`, on the tables the migrations above make, or on Postgres those of src/db/pg-migrations.ts. */
export function storeOn(sql: Sql): Store {
  const at = (k: string, { file, line, side }: CommentLocation) => [k, file, line, side] as const;
  const hasDiscussion = async (k: string, location: CommentLocation) =>
    !!await sql.get(`SELECT 1 FROM discussion_entries WHERE target_key=? AND file=? AND line=? AND side=? LIMIT 1`, at(k, location));
  const stopWaitingAt = (k: string, location: CommentLocation) =>
    sql.run(`DELETE FROM discussion_waits WHERE target_key=? AND file=? AND line=? AND side=?`, at(k, location));
  const patchText = async (k: string) => (await sql.get<{ patch: string }>(`SELECT patch FROM patches WHERE target_key=?`, [k]))?.patch ?? "";
  // What's parsed from each review's patch, by the patch's hash, for the few reviews used last.
  const parsed = new Map<string, { hash: string; positions?: Map<string, FilePositions>; renamed?: Map<string, string>; followed?: boolean; fileHashes?: FileHashes }>();
  const parsedPatch = async (k: string) => {
    const hash = await storedPatchHash(k);
    let entry = parsed.get(k);
    parsed.delete(k);
    if (entry?.hash !== hash) entry = { hash };
    parsed.set(k, entry);
    if (parsed.size > PARSED_REVIEWS) parsed.delete(parsed.keys().next().value!);
    return { entry, patch: () => patchText(k) };
  };
  const storedPatchHash = async (k: string): Promise<string> => {
    const row = await sql.get<{ hash: string | null }>(`SELECT hash FROM patches WHERE target_key=?`, [k]);
    if (!row) return patchHash("");
    if (row.hash) return row.hash;
    // A patch saved before the hash was kept.
    const hash = patchHash(await patchText(k));
    await sql.run(`UPDATE patches SET hash=? WHERE target_key=?`, [hash, k]);
    return hash;
  };
  // An approval sent to the main thread is of the diff the review showed then (src/loop.ts sendApproval): once the review
  // shows another, or another head, it no longer covers the code, and goes, as comments sent after it clear it. A diff
  // pruneOldDiffs dropped, which opening the review reads again as it was, is no other.
  const endOutlivedApproval = async (k: string) => {
    const row = await sql.get<{ head_sha: string | null; state: string | null }>(`SELECT r.head_sha, l.state FROM reviews r JOIN review_lifecycle l ON l.target_key=r.target_key WHERE r.target_key=?`, [k]);
    const lifecycle: ReviewLifecycle = JSON.parse(row?.state ?? "{}");
    if (!row || !lifecycle.approvalSent || !await sql.get(`SELECT 1 FROM patches WHERE target_key=?`, [k])) return;
    if (lifecycle.approvalSent.revision === revisionOf(row.head_sha, await storedPatchHash(k))) return;
    await sql.run(`UPDATE review_lifecycle SET state=? WHERE target_key=?`, [JSON.stringify({ ...lifecycle, approvalSent: null }), k]);
  };
  // Files were once keyed by their old path when renamed; what was saved then moves to the new path when read.
  const renamesOf = async (k: string) => {
    const { entry, patch } = await parsedPatch(k);
    return entry.renamed ??= renamedPaths(await patch());
  };
  // New writes use the new path, so the rows move once per diff.
  const followRenames = async (k: string) => {
    const { entry, patch } = await parsedPatch(k);
    const renamed = entry.renamed ??= renamedPaths(await patch());
    if (renamed.size && !entry.followed) await sql.transaction(async () => {
      for (const [from, to] of renamed) {
        // As UPDATE OR IGNORE did, a row whose key is taken at the new path stays at the old one. discussion_entries has no such key.
        await sql.run(`UPDATE draft_comment_revisions SET file=? WHERE target_key=? AND file=? AND NOT EXISTS (SELECT 1 FROM draft_comment_revisions x
          WHERE x.target_key=draft_comment_revisions.target_key AND x.file=? AND x.line=draft_comment_revisions.line AND x.side=draft_comment_revisions.side)`, [to, k, from, to]);
        await sql.run(`UPDATE discussion_entries SET file=? WHERE target_key=? AND file=?`, [to, k, from]);
        await sql.run(`UPDATE discussion_waits SET file=? WHERE target_key=? AND file=? AND NOT EXISTS (SELECT 1 FROM discussion_waits x
          WHERE x.target_key=discussion_waits.target_key AND x.file=? AND x.line=discussion_waits.line AND x.side=discussion_waits.side)`, [to, k, from, to]);
        await sql.run(`UPDATE file_views SET file=? WHERE target_key=? AND file=? AND NOT EXISTS (SELECT 1 FROM file_views x
          WHERE x.target_key=file_views.target_key AND x.file=?)`, [to, k, from, to]);
      }
    });
    entry.followed = true;
    return renamed;
  };
  const followDraftRenames = async (draft: Draft): Promise<Draft> => {
    if (!draft.comments.length) return draft;
    const renamed = await followRenames(draft.targetKey);
    if (!draft.comments.some((c) => renamed.has(c.file))) return draft;
    const moved = { ...draft, comments: draft.comments.map((c) => ({ ...c, file: renamed.get(c.file) ?? c.file })) };
    await writeDraft(sql, moved);
    return moved;
  };
  // The diff a comment on `side` is drafted on: the review's, or a LOCAL one's, what Not pushed yet showed last.
  const diffOf = async (k: string, side: CommentLocation["side"]) => {
    if (!isLocal({ side })) {
      const { entry, patch } = await parsedPatch(k);
      return { positions: entry.positions ??= diffPositions(await patch()), hash: entry.hash };
    }
    const shown = (await sql.get<{ patch: string }>(`SELECT patch FROM review_snapshots WHERE target_key=? AND head_sha=?`, [k, NOT_PUSHED]))?.patch ?? "";
    return { positions: diffPositions(shown), hash: patchHash(shown) };
  };

  const rowToMeta = (r: any): ReviewMeta => ({
    targetKey: r.target_key, kind: r.kind, number: r.number ?? undefined, repo: r.repo ?? undefined,
    title: r.title ?? undefined, author: r.author ?? undefined, base: r.base ?? undefined,
    head: r.head ?? undefined, gitRef: r.git_ref ?? undefined, url: r.url ?? undefined,
    status: r.status, createdAt: r.created_at, projectId: r.project_id ?? undefined,
    headSha: r.head_sha ?? undefined, cwd: r.cwd ?? undefined,
    // The review's reads join its lifecycle in as `lifecycle`.
    ...JSON.parse(r.lifecycle ?? "{}"),
  });
  const reviewsWithLifecycle = `SELECT r.target_key, r.kind, r.number, r.repo, r.title, r.author, r.base, r.head, r.git_ref, r.url, r.status,
    r.created_at, r.project_id, r.head_sha, r.cwd, l.state AS lifecycle FROM reviews r LEFT JOIN review_lifecycle l ON l.target_key=r.target_key`;

  return {
    ...agentCommentStore(sql),
    async listFocusThreads() {
      return sql.all<import("./focus-model").FocusThread>(`SELECT thread_id AS "threadId", target_key AS "targetKey", run_id AS "runId", focus_id AS "focusId", label, created_at AS "createdAt" FROM focus_threads ORDER BY created_at, thread_id`);
    },
    async recordFocusThread(t) {
      await sql.run(`INSERT INTO focus_threads (thread_id,target_key,run_id,focus_id,label,created_at) VALUES (?,?,?,?,?,?)`, [t.threadId, t.targetKey, t.runId, t.focusId, t.label, t.createdAt]);
    },
    async focusFindings(targetKey, runId) {
      const rows = await sql.all<Omit<import("./focus-model").FocusFinding, "introduced"> & { introduced: number | null }>(`SELECT target_key AS "targetKey", run_id AS "runId", id, focus_id AS "focusId", label, file, line, side, start_line AS "startLine", start_side AS "startSide", severity, body, evidence, introduced, status, reason, note, draft_file AS "draftFile", draft_line AS "draftLine", draft_side AS "draftSide", decided_at AS "decidedAt" FROM focus_findings WHERE target_key=? AND run_id=? ORDER BY id`, [targetKey, runId]);
      return rows.map((row) => Object.fromEntries(Object.entries({ ...row, introduced: row.introduced === null ? undefined : !!row.introduced }).filter(([, value]) => value != null)) as unknown as import("./focus-model").FocusFinding);
    },
    async saveFocusFinding(f) {
      await sql.run(`INSERT INTO focus_findings (target_key,run_id,id,focus_id,label,file,line,side,start_line,start_side,severity,body,evidence,introduced,status,reason,note,draft_file,draft_line,draft_side,decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (target_key,run_id,id) DO UPDATE SET status=excluded.status,severity=excluded.severity,reason=excluded.reason,note=excluded.note,draft_file=excluded.draft_file,draft_line=excluded.draft_line,draft_side=excluded.draft_side,decided_at=excluded.decided_at`, [f.targetKey,f.runId,f.id,f.focusId,f.label,f.file,f.line,f.side,f.startLine ?? null,f.startSide ?? null,f.severity,f.body,f.evidence,f.introduced === undefined ? null : Number(f.introduced),f.status,f.reason ?? null,f.note ?? null,f.draftFile ?? null,f.draftLine ?? null,f.draftSide ?? null,f.decidedAt ?? null]);
    },
    async clearFocusFindings(targetKey) { await sql.run(`DELETE FROM focus_findings WHERE target_key=?`, [targetKey]); },
    async getPreferences() {
      const row = await sql.get<{ value: string; revision: number; knobs: string | null; focuses: string | null }>(`SELECT value, revision, knobs, focuses FROM review_preferences WHERE id=1`);
      // No row, or a value that won't parse: defaults, as fresh copies.
      let value = {};
      try { if (row) value = JSON.parse(row.value); } catch { /* reads as defaults */ }
      const preferences = readPreferences(value, row?.knobs ?? null, row?.focuses ?? null);
      return { preferences, revision: row?.revision ?? 0 };
    },
    async savePreferences(preferences, revision) {
      const parsed = preferencesSchema.parse(preferences);
      const { knobs, focuses, ...rest } = parsed;
      // Knobs this version doesn't know, saved by a newer one before a rollback, stay for it.
      const raw = (await sql.get<{ knobs: string | null }>(`SELECT knobs FROM review_preferences WHERE id=1`))?.knobs;
      const value = JSON.stringify(rest), saved = JSON.stringify({ ...unknownKnobs(raw ?? null), ...savedKnobs(knobs) });
      const result = revision === 0
        ? await sql.run(`INSERT INTO review_preferences (id,value,revision,knobs,focuses) VALUES (1,?,1,?,?) ON CONFLICT DO NOTHING`, [value, saved, JSON.stringify(focuses)])
        : await sql.run(`UPDATE review_preferences SET value=?,knobs=?,focuses=?,revision=revision+1 WHERE id=1 AND revision=?`, [value, saved, JSON.stringify(focuses), revision]);
      if (!result.changes) throw new Error("Settings changed in another window. Reload settings before saving.");
      return { preferences: parsed, revision: revision + 1 };
    },
    async getReviewerNotes(targetKey) {
      return await sql.get<ReviewerNotesRecord>(`SELECT body, revision FROM reviewer_notes WHERE target_key=?`, [targetKey]) ?? { body: "", revision: 0 };
    },
    async saveReviewerNotes(targetKey, body, revision) {
      if (!await this.getReview(targetKey)) throw new Error("Review not found.");
      const result = revision === 0
        ? await sql.run(`INSERT INTO reviewer_notes (target_key,body,revision) VALUES (?,?,1) ON CONFLICT DO NOTHING`, [targetKey, body])
        : await sql.run(`UPDATE reviewer_notes SET body=?,revision=revision+1 WHERE target_key=? AND revision=?`, [body, targetKey, revision]);
      if (!result.changes) throw new Error("Notes changed in another window. Your text is kept here; reload the saved notes to compare.");
      return { body, revision: revision + 1 };
    },
    async saveReview(m) {
      await sql.run(
        `INSERT INTO reviews (target_key,kind,number,repo,title,author,base,head,git_ref,url,status,created_at,project_id,head_sha,cwd)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(target_key) DO UPDATE SET
           kind=excluded.kind,number=excluded.number,repo=excluded.repo,title=excluded.title,author=excluded.author,
           base=excluded.base,head=excluded.head,git_ref=excluded.git_ref,url=excluded.url,status=excluded.status,
           created_at=excluded.created_at,project_id=excluded.project_id,head_sha=excluded.head_sha,cwd=excluded.cwd`,
        [
          m.targetKey, m.kind, m.number ?? null, m.repo ?? null, m.title ?? null, m.author ?? null, m.base ?? null, m.head ?? null,
          m.gitRef ?? null, m.url ?? null, m.status, m.createdAt, m.projectId ?? null, m.headSha ?? null, m.cwd ?? null,
        ],
      );
      await endOutlivedApproval(m.targetKey);
    },
    async getReview(k) {
      const r = await sql.get(`${reviewsWithLifecycle} WHERE r.target_key=?`, [k]);
      return r ? rowToMeta(r) : null;
    },
    async listReviews() {
      return (await sql.all(`${reviewsWithLifecycle} ORDER BY r.created_at DESC, r.target_key`)).map(rowToMeta);
    },
    async setStatus(k, status) {
      await sql.run(`UPDATE reviews SET status=? WHERE target_key=?`, [status, k]);
    },
    async setLifecycle(k, state) {
      const stored = (await sql.get<{ state: string }>(`SELECT state FROM review_lifecycle WHERE target_key=?`, [k]))?.state;
      const merged: ReviewLifecycle = { ...JSON.parse(stored ?? "{}"), ...state };
      // Kept short: every read of the review carries its lifecycle.
      if (state.activity) merged.activity = state.activity.slice(-ACTIVITY_KEPT);
      if (state.sends) {
        const comments: DraftComment[] = JSON.parse((await sql.get<{ comments: string }>(`SELECT comments FROM drafts WHERE target_key=?`, [k]))?.comments ?? "[]");
        const named = new Set([...comments.map((c) => c.sendN), ...Object.values(merged.threadSends ?? {}).map((t) => t.sendN)]);
        merged.sends = state.sends.filter((send, i) => i >= state.sends!.length - SENDS_KEPT || named.has(send.n));
      }
      const next = JSON.stringify(merged);
      // The review-state pass sets each review's facts every minute, mostly as they were.
      if (next === stored) return;
      await sql.run(`INSERT INTO review_lifecycle (target_key,state) VALUES (?,?) ON CONFLICT(target_key) DO UPDATE SET state=excluded.state`, [k, next]);
    },
    async getReviewContext(k) {
      return (await sql.get<{ text: string }>(`SELECT text FROM review_context WHERE target_key=?`, [k]))?.text ?? null;
    },
    async setReviewContext(k, text) {
      if (text === null) await sql.run(`DELETE FROM review_context WHERE target_key=?`, [k]);
      else await sql.run(`INSERT INTO review_context (target_key,text) VALUES (?,?) ON CONFLICT(target_key) DO UPDATE SET text=excluded.text`, [k, text]);
    },
    transaction(fn) {
      return sql.transaction(() => fn(this));
    },
    async deleteReview(k) {
      await sql.transaction(async () => {
        for (const table of REVIEW_TABLES) await sql.run(`DELETE FROM ${table} WHERE target_key=?`, [k]);
      });
    },
    async mergeReview(from, into) {
      // Each of REVIEW_TABLES: its reviews, patches, guides, guide_backups, generations, agent_threads and agent_messages
      // stay with `from`, and its snapshots at commits too, and its chapter_reads, of its guide's chapters; the rest
      // moves, or joins `into`'s.
      return sql.transaction(async () => {
        const source = await this.getReview(from), target = await this.getReview(into);
        if (!source || !target || from === into) throw new Error("Review not found.");
        // Merged already: another trigger, or another window's click, got here first.
        if (source.mergedInto || target.mergedInto) return null;
        // A guide still being written for it ends, with its earlier guide back.
        await this.interruptGeneration(from);
        const now = Date.now();
        const was = await this.getDraft(from), draft = await this.getDraft(into);
        // Its Sends number on after every one this review names, their diffs and checks with them.
        const top = Math.max(0, ...(target.sends ?? []).map((send) => send.n), ...draft.comments.map((c) => c.sendN ?? 0), ...Object.values(target.threadSends ?? {}).map((sent) => sent.sendN));
        const renumbered = (head: string) => head.replace(/^send:(\d+)/, (_, n: string) => `send:${Number(n) + top}`);

        // Each comment follows its lines onto this diff, with its id, state and Send, its discussion, and the reviewer's
        // edits of it. One lost stays at its place, drafted against an older diff; one where this review has the same
        // text is this review's; one where it has another goes into the summary, its discussion with it. One a thread
        // tracks stays at its place too, where this review's comment there is another or tracked, so its report finds it;
        // with that place taken too, it stays on the review merged away, with its id, where its report finds it still.
        // One not on GitHub yet, on the other folder's lines, goes into your notes, never the summary Submit posts.
        const placements = await reanchorDraft(this, from, await this.patch(from), await this.patch(into));
        const [hash, positions] = [await this.patchHash(into), await this.diffPositions(into)];
        const codeAt = (file: string, side: CommentLocation["side"], line: number) => positions.get(file)?.[side === "LEFT" ? "left" : "right"].get(line) ?? null;
        const toSummary: DraftComment[] = [], toNotes: DraftComment[] = [], stranded: DraftComment[] = [];
        for (const c of was.comments) {
          const renumberedSend = c.sendN !== undefined ? { sendN: c.sendN + top } : {};
          let place = placements.find(({ at: placed }) => sameLocation(placed, c));
          let comment: DraftComment = { ...c, ...place ? { line: place.line, ...place.startLine !== undefined ? { startLine: place.startLine } : {} } : {}, ...renumberedSend };
          let there = draft.comments.find((other) => sameLocation(other, comment));
          if (!isLocal(c) && there && c.id !== undefined && (there.body !== c.body || there.id !== undefined) && !draft.comments.some((other) => sameLocation(other, c))) {
            place = undefined;
            comment = { ...c, ...renumberedSend };
            there = undefined;
          }
          if (isLocal(c) || there && there.body !== c.body) {
            (isLocal(c) ? toNotes : toSummary).push(c);
            // One a thread tracks, which keeps its id, keeps its discussion too, in this review's summary's.
            if (c.id !== undefined) {
              stranded.push({ ...c, ...renumberedSend });
              await sql.run(`UPDATE discussion_entries SET target_key=?, file=?, line=?, side=?, start_line=NULL WHERE target_key=? AND file=? AND line=? AND side=?`, [...at(into, SUMMARY_AT), ...at(from, c)]);
              if ((await stopWaitingAt(from, c)).changes) await sql.run(`INSERT INTO discussion_waits (target_key,file,line,side) VALUES (?,?,?,?) ON CONFLICT DO NOTHING`, at(into, SUMMARY_AT));
            } else await sql.run(`DELETE FROM discussion_entries WHERE target_key=? AND file=? AND line=? AND side=?`, at(from, c));
            continue;
          }
          if (there) {
            if (there.id === undefined) {
              for (const key of TRACKING) if (comment[key] !== undefined) Object.assign(there, { [key]: comment[key] });
            } else if (c.id !== undefined) stranded.push({ ...c, ...renumberedSend });
          } else {
            draft.comments.push(comment);
            const kept = place ? null : await sql.get<{ patch_hash: string; code: string | null; start_code: string | null }>(`SELECT patch_hash, code, start_code FROM draft_comment_revisions WHERE target_key=? AND file=? AND line=? AND side=?`, at(from, c));
            const revision = kept ?? { patch_hash: hash, code: codeAt(comment.file, comment.side, comment.line), start_code: comment.startLine === undefined ? null : codeAt(comment.file, comment.startSide ?? comment.side, comment.startLine) };
            await sql.run(`INSERT INTO draft_comment_revisions (target_key,file,line,side,patch_hash,code,start_code) VALUES (?,?,?,?,?,?,?)
              ON CONFLICT(target_key,file,line,side) DO UPDATE SET patch_hash=excluded.patch_hash, code=excluded.code, start_code=excluded.start_code`,
              [...at(into, comment), revision.patch_hash, revision.code, revision.start_code]);
          }
          await sql.run(`UPDATE discussion_entries SET target_key=?, line=?, start_line=CASE WHEN start_line IS NULL THEN NULL ELSE COALESCE(?, start_line + ?) END WHERE target_key=? AND file=? AND line=? AND side=?`,
            [into, comment.line, place?.startLine ?? null, comment.line - c.line, ...at(from, c)]);
          if ((await stopWaitingAt(from, c)).changes) await sql.run(`INSERT INTO discussion_waits (target_key,file,line,side) VALUES (?,?,?,?) ON CONFLICT DO NOTHING`, at(into, comment));
          await sql.run(`UPDATE agent_comment_changes SET target_key=?, line=? WHERE target_key=? AND file=? AND line=? AND side=?`, [into, comment.line, ...at(from, c)]);
        }

        // The summaries joined, this one's first, yours if either was; the verdict you chose, this review's if both did.
        const bodies = [draft.body, was.body].filter((body) => body.trim());
        const one = bodies.length === 1 && !toSummary.length ? (draft.body.trim() ? draft : was) : null;
        const agents = !!bodies.length && !toSummary.length && [draft, was].every((d) => !d.body.trim() || d.bodyAuthor === "agent");
        await writeDraft(sql, {
          ...draft, body: toSummary.reduce((body, c) => withSummaryLine(body, summaryLine(c)), bodies.join("\n\n")),
          verdict: draft.verdictChosen || !was.verdictChosen ? draft.verdict : was.verdict, verdictChosen: draft.verdictChosen || was.verdictChosen || undefined,
          bodyAuthor: agents ? "agent" : undefined, written: one?.written, suggestedVerdict: draft.suggestedVerdict ?? was.suggestedVerdict, unchecked: draft.unchecked ?? was.unchecked,
        });
        await sql.run(`UPDATE discussion_entries SET target_key=? WHERE target_key=? AND file=? AND line=? AND side=?`, [into, ...at(from, SUMMARY_AT)]);
        if ((await stopWaitingAt(from, SUMMARY_AT)).changes) await sql.run(`INSERT INTO discussion_waits (target_key,file,line,side) VALUES (?,?,?,?) ON CONFLICT DO NOTHING`, at(into, SUMMARY_AT));
        // Discussions about GitHub threads (src/draft.ts githubThreadAt) go with the PR's threads, which are this review's too.
        for (const thread of await sql.all<CommentLocation>(`SELECT DISTINCT file, line, side FROM discussion_entries WHERE target_key=? AND line=0 AND file LIKE 'github:%'`, [from])) {
          await sql.run(`UPDATE discussion_entries SET target_key=? WHERE target_key=? AND file=? AND line=? AND side=?`, [into, ...at(from, thread)]);
          if ((await stopWaitingAt(from, thread)).changes) await sql.run(`INSERT INTO discussion_waits (target_key,file,line,side) VALUES (?,?,?,?) ON CONFLICT DO NOTHING`, at(into, thread));
        }
        const id = source.kind !== "pr" && source.feature ? localIdOf({ ...source, feature: source.feature }) : reviewIdentity(source).id;
        const notes = [(await this.getReviewerNotes(from)).body, ...toNotes.length ? [[`Not on GitHub yet, from \`${id}\`:`, ...toNotes.map((c) => summaryLine(c))].join("\n")] : []];
        if (notes.some((body) => body.trim())) {
          await sql.run(`INSERT INTO reviewer_notes (target_key,body,revision) VALUES (?,?,1) ON CONFLICT(target_key) DO UPDATE SET body=excluded.body, revision=reviewer_notes.revision+1`,
            [into, [(await this.getReviewerNotes(into)).body, ...notes].filter((body) => body.trim()).join("\n\n")]);
        }
        const context = await this.getReviewContext(from);
        if (context) await this.setReviewContext(into, [await this.getReviewContext(into), context].filter(Boolean).join("\n\n"));

        // Of two marks on a file, the one this diff matches, else the newer. Not those on its Not pushed yet's files, another
        // folder's.
        const marks = await this.getFileViews(into), theirs = (await this.getFileViews(from)).filter((view) => !view.file.startsWith(notPushedView("")));
        const current = (await this.fileHashes(into)).current(theirs.map((view) => view.file));
        for (const view of theirs) {
          const mine = marks.find((mark) => mark.file === view.file);
          if (!mine || mine.hash !== current.get(view.file) && (view.hash === current.get(view.file) || view.viewedAt > mine.viewedAt)) await this.setFileViewed(into, view.file, view.hash, view.viewedAt);
        }

        // Its Sends' diffs move; its diffs at commits are copied where this review has none, for Since your review. Not
        // its Not pushed yet: another folder's, which this review's LOCAL comments aren't on.
        for (const { head_sha } of await sql.all<{ head_sha: string }>(`SELECT head_sha FROM review_snapshots WHERE target_key=? ORDER BY head_sha`, [from])) {
          if (head_sha === NOT_PUSHED || head_sha === `${NOT_PUSHED}${FILES}`) continue;
          const head = renumbered(head_sha);
          await sql.run(`INSERT INTO review_snapshots (target_key,head_sha,patch,created_at) SELECT ?, ?, patch, created_at FROM review_snapshots WHERE target_key=? AND head_sha=?
            ON CONFLICT(target_key,head_sha) DO ${head === head_sha ? "NOTHING" : "UPDATE SET patch=excluded.patch"}`, [into, head, from, head_sha]);
          if (head !== head_sha) await sql.run(`DELETE FROM review_snapshots WHERE target_key=? AND head_sha=?`, [from, head_sha]);
        }
        for (const row of await sql.all<{ head_sha: string; item_id: string; data: string }>(`SELECT head_sha, item_id, data FROM assessment_items WHERE target_key=? ORDER BY head_sha, item_id`, [from])) {
          await sql.run(`INSERT INTO assessment_items (target_key,head_sha,item_id,data) VALUES (?,?,?,?) ON CONFLICT(target_key,head_sha,item_id) DO NOTHING`, [into, renumbered(row.head_sha), row.item_id, row.data]);
        }
        for (const row of await sql.all<{ head_sha: string; data: string; assessed_at: number }>(`SELECT head_sha, data, assessed_at FROM assessment_runs WHERE target_key=? ORDER BY head_sha`, [from])) {
          const head = renumbered(row.head_sha);
          await sql.run(`INSERT INTO assessment_runs (target_key,head_sha,data,assessed_at) VALUES (?,?,?,?) ON CONFLICT(target_key,head_sha) DO NOTHING`,
            [into, head, head === row.head_sha ? row.data : JSON.stringify({ ...JSON.parse(row.data), headSha: head }), row.assessed_at]);
        }
        // What it read of the PR's threads, and its replies to them, where this review has none.
        await sql.run(`INSERT INTO feedback_threads (target_key,thread_id,data,resolved_seen_at) SELECT ?, thread_id, data, resolved_seen_at FROM feedback_threads WHERE target_key=? ON CONFLICT(target_key,thread_id) DO NOTHING`, [into, from]);
        await sql.run(`INSERT INTO feedback_fetches (target_key,fetched_at,pr_updated_at) SELECT ?, fetched_at, pr_updated_at FROM feedback_fetches WHERE target_key=? ON CONFLICT(target_key) DO NOTHING`, [into, from]);
        await sql.run(`INSERT INTO reply_drafts (target_key,thread_id,body,author,updated_at) SELECT ?, thread_id, body, author, updated_at FROM reply_drafts WHERE target_key=? ON CONFLICT(target_key,thread_id) DO NOTHING`, [into, from]);
        // The reviewer's removals of its agent's comments, so this review's agent doesn't raise them again.
        await sql.run(`UPDATE agent_comment_changes SET target_key=? WHERE target_key=?`, [into, from]);
        // Focus identities follow the review; findings belong to another head, so only this review's survive.
        await sql.run(`UPDATE focus_threads SET target_key=? WHERE target_key=?`, [into, from]);
        await sql.run(`DELETE FROM focus_findings WHERE target_key=?`, [from]);
        // Its agent's conversation goes on here, unless this review has one: then it's kept apart, named in mergedFrom.
        const agentThreadId = await this.getAssistantThread(from);
        const adopted = !!agentThreadId && !await this.getAssistantThread(into);
        if (adopted) await sql.run(`UPDATE assistant_threads SET target_key=? WHERE target_key=?`, [into, from]);
        // An adopted conversation brings the review agent picked for it, over this review's own pick, so its next
        // conversation starts on the agent of the one that went on here; with none picked, this review keeps its own.
        const reviewAgent = adopted && source.reviewAgent ? { reviewAgent: source.reviewAgent } : {};

        // Thread Sends from both: the later Send's.
        const sends = [...target.sends ?? [], ...(source.sends ?? []).map((send) => ({ ...send, n: send.n + top }))];
        const sentAt = (n: number) => sends.find((send) => send.n === n)?.at ?? 0;
        const threadSends = { ...target.threadSends };
        for (const [id, sent] of Object.entries(source.threadSends ?? {})) {
          const moved = { ...sent, sendN: sent.sendN + top };
          if (!threadSends[id] || sentAt(moved.sendN) > sentAt(threadSends[id].sendN)) threadSends[id] = moved;
        }
        const mainThread = target.mainThread ?? source.mainThread ?? null;
        const implementers = [...target.implementers ?? [], ...source.implementers ?? [], ...source.mainThread ? [source.mainThread] : []]
          .filter((thread, i, all) => thread.threadId !== mainThread?.threadId && all.findIndex((other) => other.threadId === thread.threadId) === i);
        const pinned = [target.pinnedAt, source.pinnedAt].filter((pin): pin is number => pin != null);
        const branches = [...target.keptBranches ?? [], ...source.keptBranches ?? []].filter((kept, i, all) => all.findIndex((other) => other.branch === kept.branch) === i);
        await this.setLifecycle(into, {
          // What the sync knows of the PR, where this review doesn't yet, so nothing it alerted alerts again.
          ...Object.fromEntries(SYNC_OWNED.filter((field) => target[field] == null && source[field] != null).map((field) => [field, source[field]])),
          sends, threadSends, mainThread, implementers,
          readyToApprove: target.readyToApprove ?? source.readyToApprove ?? null,
          doneForMe: { ...source.doneForMe, ...target.doneForMe },
          activity: [...target.activity ?? [], ...source.activity ?? []].sort((a, b) => a.at - b.at),
          reviewBodies: [...target.reviewBodies ?? [], ...source.reviewBodies ?? []].sort((a, b) => a.at - b.at),
          name: target.name ?? source.name ?? null, pinnedAt: pinned.length ? Math.min(...pinned) : null, sectionId: target.sectionId ?? source.sectionId ?? null,
          ...(source.submittedAt ?? 0) > (target.submittedAt ?? 0) ? { submittedVerdict: source.submittedVerdict, submittedAt: source.submittedAt, submittedHeadSha: source.submittedHeadSha, submittedReviewId: source.submittedReviewId } : {},
          ...branches.length ? { keptBranches: branches } : {},
          ...target.feature?.prReview ? { feature: { ...target.feature, prReview: undefined } } : {},
          prOffer: null, mergeDeclined: null, ...reviewAgent,
          mergedFrom: [...target.mergedFrom ?? [], ...source.mergedFrom ?? [], { key: from, at: now, id, agentThreadId: adopted ? null : agentThreadId }],
        });

        // What's left of it: archived, empty but for the tracked comments this review couldn't take, so no comment's id
        // is in two reviews, and pointing here.
        await writeDraft(sql, { targetKey: from, verdict: "COMMENT", body: "", comments: stranded });
        for (const table of ["draft_comment_revisions", "discussion_waits", "file_views", "reviewer_notes", "review_context", "assessment_items", "assessment_runs", "feedback_threads", "feedback_fetches", "reply_drafts"]) {
          await sql.run(`DELETE FROM ${table} WHERE target_key=?`, [from]);
        }
        await this.setLifecycle(from, { archivedAt: now, mergedInto: into, mergedAt: now, sends: [], threadSends: {}, mainThread: null, implementers: [], readyToApprove: null, pinnedAt: null, prOffer: null });
        // One that keeps a tracked comment goes without its repo, its link and key kept: 1.8.1's Submit, agent tools and
        // sync need one, so after a rollback none of them posts that comment (CHANGELOG, 1.9.0). Its id comes from its link.
        if (stranded.length && source.repo) await sql.run(`UPDATE reviews SET repo=NULL WHERE target_key=?`, [from]);
        const moved: MergeNote = { comments: was.comments.length, summary: !!was.body.trim(), sends: source.sends?.length ?? 0 };
        if (draft.verdictChosen && was.verdictChosen && draft.verdict !== was.verdict) moved.verdict = was.verdict;
        return { moved, adopted };
      });
    },
    async savePatch(k, patch) {
      // Hashed as it's stored.
      const stored = withoutNul(patch);
      await sql.run(
        `INSERT INTO patches (target_key,patch,hash) VALUES (?,?,?)
         ON CONFLICT(target_key) DO UPDATE SET patch=excluded.patch, hash=excluded.hash`,
        [k, stored, patchHash(stored)],
      );
      await endOutlivedApproval(k);
    },
    patch: patchText,
    async hasPatch(k) {
      return !!await sql.get(`SELECT 1 FROM patches WHERE target_key=? AND patch != ''`, [k]);
    },
    async dropPatch(k) {
      await sql.transaction(async () => {
        await sql.run(`DELETE FROM patches WHERE target_key=?`, [k]);
        await sql.run(`DELETE FROM guide_backups WHERE target_key=?`, [k]);
      });
    },
    patchHash: storedPatchHash,
    async diffPositions(k) {
      const { entry, patch } = await parsedPatch(k);
      return entry.positions ??= diffPositions(await patch());
    },
    async fileHashes(k) {
      const { entry, patch } = await parsedPatch(k);
      // The patch is read in this call's turn of the queue: its hashes are taken later, when asked for.
      if (!entry.fileHashes) {
        const text = await patch();
        entry.fileHashes = fileHashCache(() => text);
      }
      return entry.fileHashes;
    },
    async saveGuide(k, guide) {
      await sql.run(
        `INSERT INTO guides (target_key,guide) VALUES (?,?)
         ON CONFLICT(target_key) DO UPDATE SET guide=excluded.guide`,
        [k, JSON.stringify(guide)],
      );
    },
    async getGuide(k) {
      const row = await sql.get<{ guide: string }>(`SELECT guide FROM guides WHERE target_key=?`, [k]);
      if (!row) return null;
      const guide = renameOverviewChapter(JSON.parse(row.guide) as Guide);
      const renamed = await renamesOf(k);
      if (!renamed.size) return guide;
      return { ...guide, sections: guide.sections.map((s) => ({ ...s, diffs: s.diffs.map((d) => ({ ...d, file: renamed.get(d.file) ?? d.file })) })), unplacedFiles: guide.unplacedFiles.map((f) => renamed.get(f) ?? f) };
    },
    async beginGeneration(k) {
      const id = randomUUID();
      await sql.transaction(async () => {
        await sql.run(`INSERT INTO generations (target_key,generation_id) VALUES (?,?) ON CONFLICT(target_key) DO UPDATE SET generation_id=excluded.generation_id, worker_id=NULL`, [k, id]);
        await sql.run(`DELETE FROM guides WHERE target_key=?`, [k]);
        await sql.run(`UPDATE reviews SET status='generating' WHERE target_key=?`, [k]);
        // Restarting a review (new PR link, `bb review`, Re-review) takes it out of the reviewer's archive.
        if ((await this.getReview(k))?.userArchivedAt) await this.setLifecycle(k, { userArchivedAt: null });
      });
      return id;
    },
    async isCurrentGeneration(k, id) {
      return (await sql.get<{ generation_id: string }>(`SELECT generation_id FROM generations WHERE target_key=?`, [k]))?.generation_id === id;
    },
    async setGenerationWorker(k, id, workerId) {
      await sql.run(`UPDATE generations SET worker_id=? WHERE target_key=? AND generation_id=?`, [workerId, k, id]);
    },
    async generationOf(workerId) {
      // Worker ids are spawned threads', so one names one generation; the first review, as listGenerationWorkers orders them.
      return (await sql.get<{ target_key: string }>(`SELECT target_key FROM generations WHERE worker_id=? ORDER BY target_key LIMIT 1`, [workerId]))?.target_key ?? null;
    },
    async generationWorker(k) {
      return (await sql.get<{ worker_id: string | null }>(`SELECT worker_id FROM generations WHERE target_key=?`, [k]))?.worker_id ?? null;
    },
    async listGenerationWorkers() {
      return (await sql.all<{ target_key: string; worker_id: string }>(`SELECT target_key, worker_id FROM generations WHERE worker_id IS NOT NULL ORDER BY target_key, worker_id`))
        .map((row) => ({ targetKey: row.target_key, workerId: row.worker_id }));
    },
    async interruptGenerations() {
      const interrupted = (await sql.all<{ target_key: string; worker_id: string | null }>(`SELECT r.target_key, g.worker_id FROM reviews r LEFT JOIN generations g ON g.target_key=r.target_key WHERE r.status='generating' ORDER BY r.target_key`))
        .map((row) => ({ targetKey: row.target_key, workerId: row.worker_id ?? null }));
      await sql.transaction(async () => {
        // An interrupted rebuild gets its previous guide back.
        for (const { targetKey } of interrupted) await this.restoreGuide(targetKey);
        // Completed identities are also durable notification receipts. Only
        // workers interrupted by this reload lose the right to finalize.
        await sql.run(`DELETE FROM generations WHERE target_key IN (SELECT target_key FROM reviews WHERE status='generating')`);
        await sql.run(`UPDATE reviews SET status='error' WHERE status='generating'`);
      });
      return interrupted;
    },
    async interruptGeneration(k) {
      return sql.transaction(async () => {
        if ((await this.getReview(k))?.status !== "generating") return false;
        await this.restoreGuide(k);
        await sql.run(`DELETE FROM generations WHERE target_key=?`, [k]);
        await sql.run(`UPDATE reviews SET status='error' WHERE target_key=?`, [k]);
        return true;
      });
    },
    async backupGuide(k) {
      const guide = await this.getGuide(k);
      const review = await this.getReview(k);
      if (!guide || !review) return;
      const patch = await this.patch(k);
      await sql.run(`INSERT INTO guide_backups (target_key,data) VALUES (?,?) ON CONFLICT(target_key) DO UPDATE SET data=excluded.data`,
        [k, JSON.stringify({ guide, patch, headSha: review.headSha ?? null, base: review.base ?? null, head: review.head ?? null, gitRef: review.gitRef ?? null })]);
    },
    async restoreGuide(k) {
      const row = await sql.get<{ data: string }>(`SELECT data FROM guide_backups WHERE target_key=?`, [k]);
      if (!row) return false;
      // A guide the worker already submitted stands; only an empty review gets the kept one back.
      if (await this.getGuide(k)) {
        await this.dropGuideBackup(k);
        return false;
      }
      const kept = JSON.parse(row.data);
      const replaced = await this.patch(k);
      await sql.transaction(async () => {
        await this.savePatch(k, kept.patch);
        await this.saveGuide(k, kept.guide);
        await sql.run(`UPDATE reviews SET head_sha=?, base=?, head=?, git_ref=? WHERE target_key=?`, [kept.headSha, kept.base, kept.head, kept.gitRef, k]);
        await endOutlivedApproval(k);
        await sql.run(`DELETE FROM guide_backups WHERE target_key=?`, [k]);
        // Unsent comments moved to the replaced diff move back with it.
        await this.rebaseDraftComments(k, await reanchorDraft(this, k, replaced, kept.patch));
      });
      return true;
    },
    async guideBackupHead(k) {
      const row = await sql.get<{ data: string }>(`SELECT data FROM guide_backups WHERE target_key=?`, [k]);
      return row ? JSON.parse(row.data).headSha ?? null : null;
    },
    async dropGuideBackup(k) {
      await sql.run(`DELETE FROM guide_backups WHERE target_key=?`, [k]);
    },
    async getDraft(k) {
      const row = await sql.get<{ verdict: Verdict; body: string; comments: string; meta: string | null }>(`SELECT verdict, body, comments, meta FROM drafts WHERE target_key=?`, [k]);
      if (!row) return { targetKey: k, verdict: "COMMENT", body: "", comments: [] };
      return followDraftRenames({ targetKey: k, verdict: row.verdict, body: row.body, comments: JSON.parse(row.comments), ...(row.meta ? JSON.parse(row.meta) : {}) });
    },
    async upsertDraftComment(k, c) {
      // The comment and the diff it was drafted on, together: Postgres refuses a revisions row for a path past about 2.7 KB.
      return sql.transaction(async () => {
        const d = await this.getDraft(k);
        const i = d.comments.findIndex((x) => x.file === c.file && x.line === c.line && x.side === c.side);
        if (i >= 0) d.comments[i] = savedOver(d.comments[i], c); else d.comments.push(savedOver(undefined, c));
        await writeDraft(sql, d);
        const { positions: all, hash } = await diffOf(k, c.side);
        const positions = all.get(c.file);
        const code = positions?.[diffSide(c.side) === "LEFT" ? "left" : "right"].get(c.line) ?? null;
        const startCode = c.startLine === undefined ? null : positions?.[diffSide(c.startSide ?? c.side) === "LEFT" ? "left" : "right"].get(c.startLine) ?? null;
        await sql.run(`INSERT INTO draft_comment_revisions (target_key,file,line,side,patch_hash,code,start_code) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(target_key,file,line,side) DO UPDATE SET patch_hash=excluded.patch_hash, code=excluded.code, start_code=excluded.start_code`,
          [k, c.file, c.line, c.side, hash, code, startCode]);
        return d;
      }).catch((error: unknown) => {
        // Renames it followed were rolled back with it.
        const entry = parsed.get(k);
        if (entry) entry.followed = false;
        throw error;
      });
    },
    async editDraftComment(k, at, body, severity, evidence, introduced) {
      const d = await this.getDraft(k);
      const comment = d.comments.find((c) => sameLocation(c, at));
      if (!comment) return null;
      const before = { ...comment };
      comment.body = body;
      if (severity) comment.severity = severity;
      else if (severity === null) delete comment.severity;
      if (evidence) comment.evidence = evidence;
      else if (evidence === null) delete comment.evidence;
      if (introduced === false) comment.introduced = false;
      else if (introduced) delete comment.introduced;
      if (edited(before, comment)) reopen(comment);
      await writeDraft(sql, d);
      return d;
    },
    async trackComments(k, changes) {
      const d = await this.getDraft(k);
      for (const { at, ...fields } of changes) {
        const comment = d.comments.find((c) => sameLocation(c, at));
        if (!comment) continue;
        for (const key of TRACKING) {
          if (!Object.hasOwn(fields, key)) continue;
          if (fields[key] === undefined) delete comment[key];
          else Object.assign(comment, { [key]: fields[key] });
        }
      }
      await writeDraft(sql, d);
      return d;
    },
    async deleteDraftComment(k, at) {
      const d = await this.getDraft(k);
      const index = d.comments.findIndex((c) => sameLocation(c, at));
      if (index < 0) return null;
      d.comments.splice(index, 1);
      await writeDraft(sql, d);
      return d;
    },
    async setVerdict(k, verdict, body) {
      // A summary saved unchanged keeps whoever wrote it.
      const changed = body !== undefined && body !== (await this.getDraft(k)).body;
      return this.updateSummary(k, { verdict, verdictChosen: true, ...(changed ? { body, bodyAuthor: undefined, written: undefined } : {}) });
    },
    async updateSummary(k, change) {
      const d = { ...await this.getDraft(k), ...change };
      await writeDraft(sql, d);
      return this.getDraft(k);
    },
    async staleDraftComments(k) {
      const hash = await this.patchHash(k);
      const stale: DraftComment[] = [];
      // A LOCAL comment is on what Not pushed yet showed, which Submit never posts.
      for (const c of (await this.getDraft(k)).comments.filter((c) => !isLocal(c))) {
        const row = await sql.get<{ patch_hash: string }>(`SELECT patch_hash FROM draft_comment_revisions WHERE target_key=? AND file=? AND line=? AND side=?`, [k, c.file, c.line, c.side]);
        if (row?.patch_hash !== hash) stale.push(c);
      }
      return stale;
    },
    async clearSubmittedDraft(submitted, keepSummary) {
      const current = await this.getDraft(submitted.targetKey);
      const before = current.comments.length;
      // A rebuild since the POST may have moved a submitted comment, to a file's new path too, and a save may have changed
      // only the whitespace or line endings around its text: one otherwise unchanged but for its lines is the same comment.
      const placeless = (c: DraftComment) => JSON.stringify([c.file, c.side, c.startSide, receiptText(c.body), c.severity, c.introduced, c.author]);
      const renamed = await renamesOf(submitted.targetKey);
      for (const old of submitted.comments) {
        let index = current.comments.findIndex((c) => JSON.stringify(c) === JSON.stringify(old));
        if (index < 0) index = current.comments.findIndex((c) => placeless(c) === placeless({ ...old, file: renamed.get(old.file) ?? old.file }));
        if (index >= 0) current.comments.splice(index, 1);
      }
      const posted = !keepSummary && receiptText(current.body) === receiptText(submitted.body) && current.verdict === submitted.verdict;
      // An empty Comment summary taken out leaves the draft's as it was.
      const summary = posted && (!!current.body || current.verdict !== "COMMENT");
      if (posted) {
        current.body = "";
        current.verdict = "COMMENT";
        delete current.bodyAuthor; delete current.suggestedVerdict; delete current.written; delete current.verdictChosen; delete current.unchecked;
      }
      await writeDraft(sql, current);
      return { comments: before - current.comments.length, summary };
    },
    async listDiscussions(k) {
      // Startup asks of every review: one with no discussion reads no patch.
      if (!await sql.get(`SELECT 1 FROM discussion_entries WHERE target_key=? UNION ALL SELECT 1 FROM discussion_waits WHERE target_key=? LIMIT 1`, [k, k])) return [];
      await followRenames(k);
      const waiting = await sql.all<CommentLocation>(`SELECT file, line, side FROM discussion_waits WHERE target_key=? ORDER BY file, line, side`, [k]);
      const discussions: Discussion[] = [];
      const entries = await sql.all<{ file: string; line: number; side: CommentLocation["side"]; author: DiscussionEntry["author"]; kind: DiscussionEntry["kind"]; body: string; start_line: number | null; created_at: number; previous: string | null }>(
        `SELECT file, line, side, author, kind, body, start_line, created_at, previous FROM discussion_entries WHERE target_key=? ORDER BY id`, [k]);
      for (const row of entries) {
        const location: CommentLocation = { file: row.file, line: row.line, side: row.side };
        let discussion = discussions.find((d) => sameLocation(d, location));
        if (!discussion) discussions.push(discussion = { ...location, entries: [], waiting: waiting.some((w) => sameLocation(w, location)) });
        // An edit's text before it, labeled as the entry's is: a comment's severity, not the summary's.
        const previous = row.kind === "edited" && row.previous ? JSON.parse(row.previous) as PreviousState : null;
        const before = previous && (isSummary(location) ? previous.body : postedBody(previous));
        discussion.entries.push({ author: row.author, kind: row.kind, body: row.body, ...(before ? { before } : {}), createdAt: row.created_at });
        if (row.start_line != null && discussion.startLine === undefined) discussion.startLine = row.start_line;
      }
      return discussions;
    },
    async addDiscussionMessage(k, location, author, body, startLine) {
      await sql.transaction(async () => {
        await sql.run(`INSERT INTO discussion_entries (target_key,file,line,side,author,kind,body,start_line,created_at) VALUES (?,?,?,?,?,'message',?,?,?)`,
          [...at(k, location), author, body, startLine ?? null, Date.now()]);
        if (author === "reviewer") await sql.run(`INSERT INTO discussion_waits (target_key,file,line,side) VALUES (?,?,?,?) ON CONFLICT DO NOTHING`, at(k, location));
        else await stopWaitingAt(k, location);
      });
    },
    async noteDiscussionChange(k, location, kind, change) {
      if (!await hasDiscussion(k, location)) return;
      await sql.transaction(async () => {
        await sql.run(`INSERT INTO discussion_entries (target_key,file,line,side,author,kind,body,created_at,previous) VALUES (?,?,?,?,'agent',?,?,?,?)`,
          [...at(k, location), kind, change?.body ?? "", Date.now(), change ? JSON.stringify(change.previous) : null]);
        await stopWaitingAt(k, location);
      });
    },
    async lastDiscussionChange(k, location) {
      const row = await sql.get<{ kind: string; body: string; previous: string | null }>(
        `SELECT kind, body, previous FROM discussion_entries WHERE target_key=? AND file=? AND line=? AND side=? AND kind != 'message' ORDER BY id DESC LIMIT 1`, at(k, location));
      if (!row || row.kind === "restored" || row.previous === null) return null;
      return { kind: row.kind as "added" | "edited" | "removed", body: row.body, previous: JSON.parse(row.previous) };
    },
    async noteDiscussionRestored(k, location) {
      await sql.run(`INSERT INTO discussion_entries (target_key,file,line,side,author,kind,body,created_at) VALUES (?,?,?,?,'reviewer','restored','',?)`,
        [...at(k, location), Date.now()]);
    },
    async deleteDiscussion(k, location) {
      await sql.transaction(async () => {
        await sql.run(`DELETE FROM discussion_entries WHERE target_key=? AND file=? AND line=? AND side=?`, at(k, location));
        await stopWaitingAt(k, location);
      });
    },
    async clearDiscussions(k) {
      await sql.transaction(async () => {
        await sql.run(`DELETE FROM discussion_entries WHERE target_key=?`, [k]);
        await sql.run(`DELETE FROM discussion_waits WHERE target_key=?`, [k]);
      });
    },
    async listWaitingDiscussions() {
      return (await sql.all<{ target_key: string; asked_at: number | null }>(
        `SELECT w.target_key, max(e.created_at) AS asked_at FROM discussion_waits w
         LEFT JOIN discussion_entries e ON e.target_key=w.target_key AND e.file=w.file AND e.line=w.line AND e.side=w.side AND e.author='reviewer'
         GROUP BY w.target_key ORDER BY w.target_key`)).map((row) => ({ targetKey: row.target_key, askedAt: row.asked_at ?? 0 }));
    },
    async stopWaiting(k) {
      return (await sql.run(`DELETE FROM discussion_waits WHERE target_key=?`, [k])).changes > 0;
    },
    async getFileViews(k) {
      await followRenames(k);
      return (await sql.all<{ file: string; hash: string; viewed_at: number }>(`SELECT file, hash, viewed_at FROM file_views WHERE target_key=? ORDER BY file`, [k]))
        .map((r) => ({ file: r.file, hash: r.hash, viewedAt: r.viewed_at }));
    },
    async setFileViewed(k, file, hash, viewedAt = Date.now()) {
      await sql.run(
        `INSERT INTO file_views (target_key,file,hash,viewed_at) VALUES (?,?,?,?)
         ON CONFLICT(target_key,file) DO UPDATE SET hash=excluded.hash, viewed_at=excluded.viewed_at`,
        [k, file, hash, viewedAt],
      );
    },
    async unsetFileViewed(k, file) {
      await sql.run(`DELETE FROM file_views WHERE target_key=? AND file=?`, [k, file]);
    },
    async getChapterReads(k) {
      return (await sql.all<{ chapter_id: string; open_ms: number; fine_at: number | null }>(`SELECT chapter_id, open_ms, fine_at FROM chapter_reads WHERE target_key=? ORDER BY chapter_id`, [k]))
        .map((r) => ({ chapterId: r.chapter_id, openMs: r.open_ms, fineAt: r.fine_at }));
    },
    async addChapterOpenTime(k, chapterId, ms) {
      await sql.run(
        `INSERT INTO chapter_reads (target_key,chapter_id,open_ms) VALUES (?,?,?)
         ON CONFLICT(target_key,chapter_id) DO UPDATE SET open_ms=chapter_reads.open_ms+excluded.open_ms`,
        [k, chapterId, ms],
      );
      return (await sql.get<{ open_ms: number }>(`SELECT open_ms FROM chapter_reads WHERE target_key=? AND chapter_id=?`, [k, chapterId]))!.open_ms;
    },
    async setChapterFine(k, chapterId) {
      const at = Date.now();
      await sql.run(
        `INSERT INTO chapter_reads (target_key,chapter_id,open_ms,fine_at) VALUES (?,?,0,?)
         ON CONFLICT(target_key,chapter_id) DO UPDATE SET fine_at=excluded.fine_at`,
        [k, chapterId, at],
      );
      return at;
    },
    async getAgentThread(k) {
      return (await sql.get<{ thread_id: string }>(`SELECT thread_id FROM agent_threads WHERE target_key=?`, [k]))?.thread_id ?? null;
    },
    async clearAgentThread(k) {
      await sql.run(`DELETE FROM agent_threads WHERE target_key=?`, [k]);
    },
    async listAgentMessages(k) {
      return (await sql.all<{ id: number; role: AgentMessage["role"]; text: string; context: string | null; created_at: number }>(
        `SELECT id, role, text, context, created_at FROM agent_messages WHERE target_key=? ORDER BY id ASC`, [k]))
        .map((r) => ({
          id: r.id,
          role: r.role,
          text: r.text,
          context: r.context ? (JSON.parse(r.context) as AgentMessageContext) : null,
          createdAt: r.created_at,
        }));
    },
    async clearAgentMessages(k) {
      await sql.run(`DELETE FROM agent_messages WHERE target_key=?`, [k]);
    },
    async getAssistantThread(k) {
      return (await sql.get<{ thread_id: string }>(`SELECT thread_id FROM assistant_threads WHERE target_key=?`, [k]))?.thread_id ?? null;
    },
    async setAssistantThread(k, threadId) {
      await sql.run(
        `INSERT INTO assistant_threads (target_key,thread_id,created_at) VALUES (?,?,?)
         ON CONFLICT(target_key) DO UPDATE SET thread_id=excluded.thread_id, created_at=excluded.created_at`,
        [k, threadId, Date.now()],
      );
    },
    async clearAssistantThread(k) {
      await sql.run(`DELETE FROM assistant_threads WHERE target_key=?`, [k]);
    },
    async listAssistantThreads() {
      return (await sql.all<{ target_key: string; thread_id: string }>(`SELECT target_key, thread_id FROM assistant_threads ORDER BY target_key`))
        .map((r) => ({ targetKey: r.target_key, threadId: r.thread_id }));
    },
    async saveSnapshot(k, headSha, patch) {
      await sql.run(`INSERT INTO review_snapshots (target_key,head_sha,patch,created_at) VALUES (?,?,?,?) ON CONFLICT(target_key,head_sha) DO UPDATE SET patch=excluded.patch`,
        [k, headSha, patch, Date.now()]);
    },
    async getSnapshot(k, headSha) {
      return (await sql.get<{ patch: string }>(`SELECT patch FROM review_snapshots WHERE target_key=? AND head_sha=?`, [k, headSha]))?.patch ?? null;
    },
    async pruneSnapshots(k, keep) {
      const rows = await sql.all<{ head_sha: string }>(`SELECT head_sha FROM review_snapshots WHERE target_key=? ORDER BY head_sha`, [k]);
      for (const { head_sha } of rows) {
        if (!keep.includes(head_sha.endsWith(FILES) ? head_sha.slice(0, -FILES.length) : head_sha)) await sql.run(`DELETE FROM review_snapshots WHERE target_key=? AND head_sha=?`, [k, head_sha]);
      }
    },
    async saveSnapshotFiles(k, head, files) {
      await this.saveSnapshot(k, `${head}${FILES}`, JSON.stringify(files));
    },
    async getSnapshotFiles(k, head) {
      const saved = await this.getSnapshot(k, `${head}${FILES}`);
      return saved === null ? null : JSON.parse(saved) as SnapshotFiles;
    },
    async saveFeedbackThreads(k, threads, prUpdatedAt) {
      const now = Date.now();
      const saved = async () => JSON.stringify(await sql.all(`SELECT thread_id, data, resolved_seen_at FROM feedback_threads WHERE target_key=? ORDER BY thread_id`, [k]));
      return sql.transaction(async () => {
        const first = !await sql.get(`SELECT 1 FROM feedback_fetches WHERE target_key=?`, [k]);
        const before = await saved();
        const previous = new Map((await sql.all<{ thread_id: string; resolved_seen_at: number | null }>(`SELECT thread_id, resolved_seen_at FROM feedback_threads WHERE target_key=? ORDER BY thread_id`, [k]))
          .map((row) => [row.thread_id, row.resolved_seen_at]));
        // When a thread was resolved isn't in GitHub's data; the first time bb saw it resolved stands in.
        // On the first read it was resolved some time before, so its last activity stands in instead.
        const seen = (thread: FeedbackThread) => previous.has(thread.id) ? previous.get(thread.id) ?? now
          : first ? Math.max(thread.createdAt, ...thread.replies.map((r) => r.createdAt)) : now;
        const rows = threads.map((thread) => ({ thread_id: thread.id, data: JSON.stringify(thread), resolved_seen_at: thread.isResolved ? seen(thread) : null }));
        // Threads read again as they were aren't written again: the review-state pass reads them every few minutes.
        if (JSON.stringify([...rows].sort((a, b) => a.thread_id < b.thread_id ? -1 : a.thread_id > b.thread_id ? 1 : 0)) !== before) {
          await sql.run(`DELETE FROM feedback_threads WHERE target_key=?`, [k]);
          for (const row of rows) {
            await sql.run(`INSERT INTO feedback_threads (target_key,thread_id,data,resolved_seen_at) VALUES (?,?,?,?)`, [k, row.thread_id, row.data, row.resolved_seen_at]);
          }
        }
        await sql.run(`INSERT INTO feedback_fetches (target_key,fetched_at,pr_updated_at) VALUES (?,?,?) ON CONFLICT(target_key) DO UPDATE SET fetched_at=excluded.fetched_at, pr_updated_at=excluded.pr_updated_at`,
          [k, now, prUpdatedAt]);
        return first || await saved() !== before;
      });
    },
    async listFeedbackThreads(k) {
      return (await sql.all<{ data: string; resolved_seen_at: number | null }>(`SELECT data, resolved_seen_at FROM feedback_threads WHERE target_key=? ORDER BY thread_id`, [k]))
        .map((row) => ({ ...(JSON.parse(row.data) as FeedbackThread), resolvedSeenAt: row.resolved_seen_at ?? null }))
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    async clearFeedbackFetches() {
      await sql.run(`DELETE FROM feedback_fetches`);
    },
    async feedbackFetched(k) {
      const row = await sql.get<{ fetched_at: number; pr_updated_at: number | null }>(`SELECT fetched_at, pr_updated_at FROM feedback_fetches WHERE target_key=?`, [k]);
      return row ? { fetchedAt: row.fetched_at, prUpdatedAt: row.pr_updated_at ?? null } : null;
    },
    async saveAssessmentItems(k, headSha, items) {
      await sql.transaction(async () => {
        for (const item of items) {
          await sql.run(`INSERT INTO assessment_items (target_key,head_sha,item_id,data) VALUES (?,?,?,?) ON CONFLICT(target_key,head_sha,item_id) DO UPDATE SET data=excluded.data`,
            [k, headSha, item.id, JSON.stringify(item)]);
        }
      });
    },
    async saveAssessmentRun(k, run) {
      await sql.run(`INSERT INTO assessment_runs (target_key,head_sha,data,assessed_at) VALUES (?,?,?,?) ON CONFLICT(target_key,head_sha) DO UPDATE SET data=excluded.data, assessed_at=excluded.assessed_at`,
        [k, run.headSha, JSON.stringify(run), run.assessedAt]);
    },
    async getAssessment(k, headSha) {
      const items = (await sql.all<{ data: string }>(`SELECT data FROM assessment_items WHERE target_key=? AND head_sha=? ORDER BY item_id`, [k, headSha]))
        .map((row) => JSON.parse(row.data) as AssessmentItem);
      const run = await sql.get<{ data: string }>(`SELECT data FROM assessment_runs WHERE target_key=? AND head_sha=?`, [k, headSha]);
      return { items, run: run ? JSON.parse(run.data) as AssessmentRun : null };
    },
    async latestAssessmentRun(k) {
      const row = await sql.get<{ data: string }>(`SELECT data FROM assessment_runs WHERE target_key=? ORDER BY assessed_at DESC, head_sha LIMIT 1`, [k]);
      return row ? JSON.parse(row.data) as AssessmentRun : null;
    },
    async setReplyDraft(k, threadId, body, author) {
      await sql.run(`INSERT INTO reply_drafts (target_key,thread_id,body,author,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(target_key,thread_id) DO UPDATE SET body=excluded.body, author=excluded.author, updated_at=excluded.updated_at`,
        [k, threadId, body, author, Date.now()]);
    },
    async listReplyDrafts(k) {
      return new Map((await sql.all<{ thread_id: string; body: string; author: ReplyDraft["author"]; updated_at: number }>(
        `SELECT thread_id, body, author, updated_at FROM reply_drafts WHERE target_key=? ORDER BY thread_id`, [k]))
        .map((row) => [row.thread_id, { body: row.body, author: row.author, updatedAt: row.updated_at } as ReplyDraft]));
    },
    async deleteReplyDraft(k, threadId) {
      await sql.run(`DELETE FROM reply_drafts WHERE target_key=? AND thread_id=?`, [k, threadId]);
    },
    async ignoreDiscovery(k) {
      await sql.run(`INSERT INTO discovery_ignores (target_key,ignored_at) VALUES (?,?) ON CONFLICT(target_key) DO UPDATE SET ignored_at=excluded.ignored_at`, [k, Date.now()]);
    },
    async unignoreDiscovery(k) {
      await sql.run(`DELETE FROM discovery_ignores WHERE target_key=?`, [k]);
    },
    async listFilterViews() {
      const rows = await sql.all<{ id: string; name: string; filters: string }>(`SELECT id, name, filters FROM filter_views ORDER BY created_at, id`);
      return rows.map((row) => ({ id: row.id, name: row.name, filters: JSON.parse(row.filters) as unknown[] }));
    },
    async saveFilterView({ id, name, filters }) {
      await sql.run(`INSERT INTO filter_views (id,name,filters,created_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, filters=excluded.filters`,
        [id, name, JSON.stringify(filters), Date.now()]);
    },
    async deleteFilterView(id) {
      await sql.run(`DELETE FROM filter_views WHERE id=?`, [id]);
    },
    async isDiscoveryIgnored(k) {
      return !!await sql.get(`SELECT 1 FROM discovery_ignores WHERE target_key=?`, [k]);
    },
    async draftCommentCode(k, { file, line, side }, end = "line") {
      const row = await sql.get<{ code: string | null; start_code: string | null }>(`SELECT code, start_code FROM draft_comment_revisions WHERE target_key=? AND file=? AND line=? AND side=?`, [k, file, line, side]);
      return (end === "start" ? row?.start_code : row?.code) ?? undefined;
    },
    async rebaseDraftComments(k, placements) {
      const diffs = { main: await diffOf(k, "RIGHT"), local: await diffOf(k, "LOCAL") };
      await sql.transaction(async () => {
        const d = await this.getDraft(k);
        const moves = new Map<DraftComment, number>();
        const starts = new Map<DraftComment, number>();
        // A LOCAL comment pushed since, onto a line of the review's diff, or one the diff lost that's in the folder.
        const sides = new Map<DraftComment, NonNullable<Placement["side"]>>();
        for (const { at, line, startLine, side } of placements) {
          const comment = d.comments.find((c) => sameLocation(c, at));
          if (comment) moves.set(comment, line);
          if (comment && startLine !== undefined) starts.set(comment, startLine);
          if (comment && side && side !== comment.side) sides.set(comment, side);
        }
        // Collisions count only among final places; a comment that would share one keeps its old place.
        for (let clash = true; clash;) {
          clash = false;
          const places = new Map<string, DraftComment[]>();
          for (const c of d.comments) {
            const place = JSON.stringify([c.file, moves.get(c) ?? c.line, sides.get(c) ?? c.side]);
            places.set(place, [...(places.get(place) ?? []), c]);
          }
          for (const group of places.values()) {
            if (group.length > 1) for (const c of group) if (moves.has(c) && (moves.get(c) !== c.line || sides.has(c))) { moves.delete(c); sides.delete(c); clash = true; }
          }
        }
        for (const c of moves.keys()) await sql.run(`DELETE FROM draft_comment_revisions WHERE target_key=? AND file=? AND line=? AND side=?`, [k, c.file, c.line, c.side]);
        await this.moveAgentCommentChanges(k, [...moves].map(([c, line]) => ({ at: { file: c.file, line: c.line, side: c.side }, line })));
        // Each comment's discussion, wait and ask move with it. Rows are found before any move, so comments that swap lines
        // don't merge their discussions.
        const discussions: Array<{ c: DraftComment; line: number; ids: Array<{ id: number }>; waiting: boolean }> = [];
        for (const [c, line] of moves) {
          discussions.push({
            c, line,
            ids: await sql.all<{ id: number }>(`SELECT id FROM discussion_entries WHERE target_key=? AND file=? AND line=? AND side=? ORDER BY id`, at(k, c)),
            waiting: (await stopWaitingAt(k, c)).changes > 0,
          });
        }
        for (const { c, line, ids, waiting } of discussions) {
          // A range's first line follows the comment's, or shifts with its last.
          for (const { id } of ids) {
            await sql.run(`UPDATE discussion_entries SET line=?, side=?, start_line=CASE WHEN start_line IS NULL THEN NULL ELSE COALESCE(?, start_line + ?) END WHERE id=?`,
              [line, sides.get(c) ?? c.side, starts.get(c) ?? null, line - c.line, id]);
          }
          if (waiting) await sql.run(`INSERT INTO discussion_waits (target_key,file,line,side) VALUES (?,?,?,?) ON CONFLICT DO NOTHING`, [k, c.file, line, sides.get(c) ?? c.side]);
        }
        const asks = (await this.getReview(k))?.commentAsks;
        if (asks?.length) {
          await this.setLifecycle(k, { commentAsks: asks.map((entry) => {
            const moved = [...moves].find(([c]) => sameLocation(c, entry));
            return moved ? { ...entry, line: moved[1], side: sides.get(moved[0]) ?? entry.side } : entry;
          }) });
        }
        // A comment new to you stays new where it moves.
        const unseen = d.comments.filter((c) => d.unseen?.some((at) => sameLocation(at, c)));
        for (const [c, line] of moves) {
          c.line = line;
          if (starts.has(c)) c.startLine = starts.get(c);
          if (sides.has(c)) c.side = sides.get(c)!;
          const { positions, hash } = isLocal(c) ? diffs.local : diffs.main;
          const code = positions.get(c.file)?.[diffSide(c.side) === "LEFT" ? "left" : "right"].get(line) ?? null;
          const startCode = c.startLine === undefined ? null : positions.get(c.file)?.[diffSide(c.startSide ?? c.side) === "LEFT" ? "left" : "right"].get(c.startLine) ?? null;
          await sql.run(`INSERT INTO draft_comment_revisions (target_key,file,line,side,patch_hash,code,start_code) VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(target_key,file,line,side) DO UPDATE SET patch_hash=excluded.patch_hash, code=excluded.code, start_code=excluded.start_code`,
            [k, c.file, line, c.side, hash, code, startCode]);
        }
        if (d.unseen) d.unseen = unseen.map(({ file, line, side }) => ({ file, line, side }));
        await writeDraft(sql, d);
      });
    },
  };
}

/** What the sync keeps of a PR, which a review merged into another gives it where it has none (mergeReview). */
const SYNC_OWNED = ["watchingSince", "watchedHead", "notifiedSignal", "latestHeadSha", "signals", "prState", "ownPr", "authorAssociation", "headFork", "prConversation", "turnGroup", "preparedSignal", "autoRunHead"] as const satisfies ReadonlyArray<keyof ReviewLifecycle>;

/** How many reviews' parsed patches stay in memory. */
const PARSED_REVIEWS = 8;
/** How many of a review's latest Sends, and of its activity, its lifecycle keeps. */
const SENDS_KEPT = 20, ACTIVITY_KEPT = 100;
/**
 * A snapshot's files are kept in review_snapshots too, as JSON (SnapshotFiles) at the snapshot's head with this after
 * it, so no migration is needed and a prune keeps them with their snapshot. No head ends with it.
 */
const FILES = ":files";

/** Whether a comment's text or lines changed: what the thread it was sent to would fix differently. */
const edited = (a: DraftComment, b: DraftComment) => a.body !== b.body || JSON.stringify(rangeOf(a)) !== JSON.stringify(rangeOf(b));

/** A comment edited: a sent one is open again, to go with the next Send, and it's no longer the agent's edit. */
function reopen(comment: DraftComment) {
  if (comment.state === "sent") comment.state = "open";
  delete comment.editedBy;
}

/** `next` saved at `stored`'s place, or at an empty one: the server's own fields are the stored comment's. */
function savedOver(stored: DraftComment | undefined, next: DraftComment): DraftComment {
  const comment: DraftComment = { ...next };
  for (const key of TRACKING) delete comment[key];
  if (!stored) return comment;
  for (const key of TRACKING) if (stored[key] !== undefined) Object.assign(comment, { [key]: stored[key] });
  if (edited(stored, comment)) reopen(comment);
  return comment;
}

const COMMENT_COUNTER = "comment-counter";

/**
 * `count` new comment ids, `c<n>`, from the install's counter in kv, in one turn of `store`'s queue (the caller's, given
 * tx): unique across reviews, so a report names one comment. A counter kv lost, as a reinstall loses it while Postgres
 * keeps the reviews, starts after the highest id they hold.
 */
export async function newCommentIds(store: AsyncStore, kv: BbPluginApi["storage"]["kv"], count: number): Promise<string[]> {
  return store.exclusive(async (tx) => {
    let last = await kv.get<number>(COMMENT_COUNTER);
    if (last === null || last === undefined) {
      last = 0;
      const number = (id: string | undefined) => Number(/^c(\d+)$/.exec(id ?? "")?.[1] ?? 0);
      for (const review of await tx.listReviews()) {
        const ids = [...(await tx.getDraft(review.targetKey)).comments.map((c) => c.id), ...Object.values(review.threadSends ?? {}).map((t) => t.id), ...(review.sends ?? []).flatMap((s) => s.ids)];
        for (const id of ids) last = Math.max(last, number(id));
      }
    }
    await kv.set(COMMENT_COUNTER, last + count);
    return Array.from({ length: count }, (_, i) => `c${last + i + 1}`);
  });
}

// Every table keyed by target_key. A new per-review table belongs here too, and in mergeReview.
export const REVIEW_TABLES = [
  "reviews", "patches", "guides", "drafts", "file_views", "agent_threads", "agent_messages",
  "generations", "draft_comment_revisions", "review_lifecycle", "reviewer_notes", "assistant_threads", "review_context",
  "discussion_entries", "discussion_waits", "review_snapshots", "feedback_threads", "feedback_fetches",
  "assessment_items", "assessment_runs", "reply_drafts", "guide_backups", "agent_comment_changes", "chapter_reads", "focus_threads", "focus_findings",
] as const;

type Placement = { at: CommentLocation; line: number; startLine?: number; side?: "RIGHT" | "LOCAL" };

/**
 * Where each unsent comment's line is in `next`, for rebaseDraftComments, and its range's first line. Comments whose
 * lines are gone are left out, as are ranges that lost an end or would no longer be a range GitHub takes. It reads
 * the draft and each comment's code first.
 */
export async function reanchorDraft(store: Pick<Store, "getDraft" | "draftCommentCode">, k: string, previous: string, next: string): Promise<Placement[]> {
  // A LOCAL comment is on Not pushed yet's diff, not the review's.
  return placeOn(store, k, (await store.getDraft(k)).comments.filter((comment) => !isLocal(comment)), previous, next);
}

/**
 * Where each of `comments` is in `next`, as reanchorDraft says, and with `side` on that side there: a LOCAL comment
 * from Not pushed yet's diff onto the review's at the PR's new head, now on GitHub, or one the review's diff lost onto
 * Not pushed yet's.
 */
export async function placeOn(store: Pick<Store, "draftCommentCode">, k: string, comments: DraftComment[], previous: string, next: string, side?: Placement["side"]): Promise<Placement[]> {
  const codes = new Map<DraftComment, { line?: string; start?: string }>();
  for (const comment of comments) {
    codes.set(comment, { line: await store.draftCommentCode(k, comment), start: comment.startLine === undefined ? undefined : await store.draftCommentCode(k, comment, "start") });
  }
  return placeComments(comments, (comment, end) => codes.get(comment)![end ?? "line"], previous, next).map((place) => side ? { ...place, side } : place);
}

function placeComments(comments: DraftComment[], codeOf: (comment: DraftComment, end?: "start") => string | undefined, previous: string, next: string): Placement[] {
  if (!comments.length) return [];
  // Each diff parsed once, not per comment.
  const [before, after] = [diffPositions(previous), diffPositions(next)];
  return comments.flatMap((comment) => {
    const placed = reanchorIn({ ...comment, code: codeOf(comment) }, before, after);
    if (placed.status === "lost") return [];
    const line = placed.status === "moved" ? placed.line : comment.line;
    if (comment.startLine === undefined) return [{ at: comment, line }];
    const start = reanchorIn({ file: comment.file, line: comment.startLine, side: comment.startSide ?? comment.side, code: codeOf(comment, "start") }, before, after);
    if (start.status === "lost") return [];
    const startLine = start.status === "moved" ? start.line : comment.startLine;
    return rangeProblem(next, { ...comment, line, startLine }) ? [] : [{ at: comment, line, startLine }];
  });
}

function patchHash(patch: string) { return createHash("sha256").update(patch).digest("hex"); }

async function writeDraft(sql: Sql, d: Draft) {
  const { bodyAuthor, suggestedVerdict, written, verdictChosen, unchecked } = d;
  // Only the agent's comments still in the draft are new to you.
  const kept = d.unseen?.filter((at) => d.comments.some((c) => c.author === "agent" && sameLocation(c, at))).map(({ file, line, side }) => ({ file, line, side }));
  const unseen = kept?.length ? kept : undefined;
  // JSON leaves out the undefined ones, which a change clears.
  const meta = JSON.stringify({ bodyAuthor, suggestedVerdict, written, verdictChosen, unchecked, unseen });
  await sql.run(
    `INSERT INTO drafts (target_key,verdict,body,comments,meta) VALUES (?,?,?,?,?)
     ON CONFLICT(target_key) DO UPDATE SET verdict=excluded.verdict,body=excluded.body,comments=excluded.comments,meta=excluded.meta`,
    [d.targetKey, d.verdict, d.body, JSON.stringify(d.comments), meta === "{}" ? null : meta],
  );
}
