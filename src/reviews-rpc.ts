// Reviews: the list, a review's page, and what it reads of the PR (checks, generated files, CODEOWNERS, file contents);
// starting, rebuilding, stopping, archiving, pinning, renaming and deleting a review. Also bb review list.
import { hasFocusWorkers } from "./focus-run";
import { forgetBefore } from "./fix-undo";
import { changedFiles, splitPatchByFile } from "./patch";
import { readFileContents, readGeneratedFiles } from "./file-contents";
import { readCheckFailures, readCheckLog } from "./check-annotations";
import { runReviewCommand } from "./review-command";
import { NOT_LISTED, runListCommand } from "./list-command";
import { createPrReview } from "./start-review";
import { isAssistantAnswering } from "./agent";
import { agentStatuses } from "./agent-status";
import type { AgentStatus } from "../lib/review-indicator";
import { personalProjectId } from "./machines";
import { needsSection } from "./needs-section";
import { identityIn, placeFacts, reviewPlaces } from "./review-places";
import { reviewIdentity } from "../lib/review-identity";
import { agentReadsHead } from "./agent-reads";
import { isMissingThread } from "./thread-errors";
import { ghPrChecksJsonArgs, runGh, runGit } from "./gh";
import { reviewRevision } from "./review-revision";
import { GUIDE_WORKER_TITLE, stopGuide } from "./generate";
import { pluginThreadsTitled } from "./thread-review";
import { recordFormerWorker } from "./former-workers";
import { parseChecks } from "./threads";
import { localDiffChanged, rerunReview, updateReview } from "./rereview";
import { heldForBranch, ownBranch, updateFeature as updateFolder } from "./feature-review";
import { feedbackProgress, type TurnOptions } from "../lib/turn";
import { findStacks } from "../lib/stacks";
import { defaultName } from "../lib/review-name";
import { diffAt, guideBehind } from "./feedback-view";
import type { ReviewMeta } from "./store";
import { ownPrOf, ownPrUnread, turnOptions } from "./turn-signals";
import { reviewNamed } from "./targets";
import { refusedFromAgents } from "./relays";
import type { PluginCliContext, PluginCliResult } from "@get-bb/plugin-sdk";
import type { RpcHandlers, ServeDeps, Subcommands } from "./server-modules";

export const PIN_USAGE = [
  "usage: bb review pin <review> [--json]",
  "       bb review unpin <review> [--json]",
  "",
  "Pins a review in BB's thread list, in Pinned after your pinned threads, as bb thread pin does a thread; unpin takes it",
  "out. A review is its key, its id (web#12, api:feat), or its PR's link or owner/repo#n: bb review list shows them, and",
  "whether each is pinned (pinnedAt). A review in Archive can't be pinned; one you archived comes back with bb review <review>.",
  "  --json  {ok, review, id, pinnedAt, alreadyPinned} (unpin: alreadyUnpinned); an error is {ok: false, error: {code, message}}",
].join("\n");

export const MOVE_USAGE = [
  "usage: bb review move <review> <section-id | section-name | threads> [--json]",
  "       bb review move <review> --clear [--json]",
  "",
  "Moves a review into one of BB's thread-list sections, by its id or exact name, or into Threads, as Move to section ›",
  "does. --clear takes it out of its section, back to its default group. Either one unpins a pinned review, as BB does a thread.",
  "A review is its key, its id (web#12, api:feat), or its PR's link or owner/repo#n: bb review list shows them, and",
  "which section each is in (sectionId). A review in Archive can't be moved. BB's list shows sections only when it",
  "isn't organized by project or machine.",
  "  --json  {ok, review, id, sectionId, alreadyThere}; an error is {ok: false, error: {code, message}}",
].join("\n");

export function register(deps: ServeDeps) {
  const { bb, store, notifications, sync, changed, reviewOwners } = deps;
  // Reviews leave the server with whose turn they are, how far your feedback got, and their place in a stack.
  // JSON round-trips drop the literal `undefined` fields rowToMeta leaves, which strict rpc output rejects.
  // A local review with no title of its own goes by its guide's (lib/review-identity.ts): `guideTitles`, by key.
  // `agents`, by key: the review agent's status in BB, which the review's rows show (lib/review-indicator.ts).
  const decorate = async (review: ReviewMeta, options: TurnOptions, stacks: ReturnType<typeof findStacks>, places: ReturnType<typeof reviewPlaces>, guideTitles: ReadonlyMap<string, string>, agents: ReadonlyMap<string, AgentStatus>) => JSON.parse(JSON.stringify({
    ...review, turn: await sync.turnOf(review, undefined, options), progress: feedbackProgress(review), stack: stacks.get(review.targetKey) ?? null, place: places.get(review.targetKey) ?? null,
    guideTitle: guideTitles.get(review.targetKey) ?? null, agentStatus: agents.get(review.targetKey) ?? null,
  }));
  /** The status in BB of each review's agent, by key, from `threads` (agents' thread ids by key), read outside the store's turn. */
  const statusesOf = async (threads: ReadonlyMap<string, string>) => {
    const statuses = await agentStatuses(bb, [...threads.values()]);
    return new Map([...threads].flatMap(([key, threadId]) => { const status = statuses.get(threadId); return status ? [[key, status] as const] : []; }));
  };
  /** The guides' titles of `reviews`' local reviews with no title of their own. */
  const guideTitles = async (tx: Pick<typeof store, "getGuide">, reviews: readonly ReviewMeta[]) => {
    const titles = new Map<string, string>();
    for (const review of reviews) {
      const title = review.kind === "ref" && !review.title ? (await tx.getGuide(review.targetKey))?.title : undefined;
      if (title) titles.set(review.targetKey, title);
    }
    return titles;
  };
  const withOwnPr = async (review: ReviewMeta | null) => review && ownPrUnread(review) ? ownPrOf(review, await sync.login()) : review;
  /** Every review, decorated with one read of the settings and the sync's cached login, without the summaries only the assistant reads. */
  const listed = async () => {
    const { options, all, titles, threads } = await store.exclusive(async (tx) => {
      const all = await tx.listReviews();
      const threads = new Map((await tx.listAssistantThreads()).map((agent) => [agent.targetKey, agent.threadId]));
      return { options: turnOptions((await tx.getPreferences()).preferences), all, titles: await guideTitles(tx, all), threads };
    });
    const agents = await statusesOf(threads);
    // The sync reads who you are on its passes; a list load never waits on gh for it.
    const login = all.some(ownPrUnread) ? sync.cachedLogin() : null;
    const reviews = all.map((review) => ownPrOf(review, login));
    const stacks = findStacks(reviews);
    const places = reviewPlaces(await placeFacts(bb, reviews), reviews);
    // Archive says which review one merged into another went to (src/merge.ts).
    const idOf = (key: string) => { const into = reviews.find((review) => review.targetKey === key); return into ? reviewIdentity({ ...into, place: places.get(key) }).id : null; };
    return await Promise.all(reviews.map(async ({ reviewBodies: _bodies, agentReads: _reads, prConversation: _said, ...review }) => ({
      ...await decorate(review, options, stacks, places, titles, agents), ...review.mergedInto ? { mergedIntoId: idOf(review.mergedInto) } : {},
    })));
  };
  /** A review whose diff pruneOldDiffs dropped reads it again when it's opened; returns why it couldn't. */
  async function rereadPrunedDiff(targetKey: string): Promise<string | undefined> {
    const review = await store.exclusive(async (tx) => {
      const review = await tx.getReview(targetKey);
      return review?.kind !== "pr" || review.status !== "ready" || !review.headSha || await tx.hasPatch(targetKey) ? null : { ...review, headSha: review.headSha };
    });
    if (!review) return;
    let patch: string;
    try {
      patch = await diffAt(store, runGh, review, review.headSha);
    } catch (error) {
      bb.log.warn(`Could not read the diff of ${targetKey} again: ${String(error)}`);
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
      const offline = /network|connect|resolve|timed? ?out|ENOTFOUND|ECONN|EAI_AGAIN|unreachable/i.test(reason);
      return `Couldn't read this review's diff from GitHub: ${reason}. The guide, your draft and notes are here${offline ? "; try again when GitHub can be reached" : ""}.`;
    }
    await store.savePatch(targetKey, patch);
    // The page's other reads ran without it. An empty diff changed nothing, and reloading would read it again.
    if (patch) bb.realtime.publish(`review:${targetKey}`, { ts: Date.now() });
  }
  const handlers = {
    async getReviewBundle({ targetKey, knownRevision }) {
      // One merged into another review opens that one (src/merge.ts).
      const tombstone = await store.getReview(targetKey);
      const into = tombstone?.mergedInto ? await store.getReview(tombstone.mergedInto) : null;
      if (into) {
        const all = await store.listReviews();
        return { review: null, guide: null, patch: null, revision: "", mergedInto: { targetKey: into.targetKey, id: identityIn(await placeFacts(bb, all), all, into).id } };
      }
      const diffError = await rereadPrunedDiff(targetKey);
      const { revision, found, listedNow, agent } = await store.exclusive(async (tx) => ({ revision: await reviewRevision(tx, targetKey), found: await tx.getReview(targetKey), listedNow: await tx.listReviews(), agent: await tx.getAssistantThread(targetKey) }));
      const owned = await withOwnPr(found);
      const agents = await statusesOf(new Map(agent ? [[targetKey, agent]] : []));
      // As the list asks it, so the page's id is the list's.
      const facts = await placeFacts(bb, listedNow);
      // What the page shows of it, read in one turn.
      return store.exclusive(async (tx) => {
        const all = await tx.listReviews();
        const stacks = findStacks(all);
        const review = owned && await decorate(owned, turnOptions((await tx.getPreferences()).preferences), stacks, reviewPlaces(facts, all), await guideTitles(tx, [owned]), agents);
        if (review?.focusRun) {
          review.focusFindings = await tx.focusFindings(targetKey, review.focusRun.id);
          review.focusHead = await agentReadsHead(tx, targetKey);
        }
        // Reads of a local review's earlier diff don't count toward its rebuilt one, which the client can't tell apart.
        if (review?.agentReads && review.agentReads.head !== await agentReadsHead(tx, targetKey)) review.agentReads = null;
        // A folder's review of a branch that isn't the PR's, by any of its names, as one Make it PR #n's review linked: by its branch.
        const elsewhere = (folder: ReviewMeta) => folder.feature && owned?.head && !ownBranch(folder.feature, owned.head) ? { branch: folder.feature.branch } : {};
        // The PR's own review names the folder's review offering to merge with it (src/merge.ts), and its comments; not
        // one you kept apart from it, nor one of another branch that Make it PR #n's review hasn't made its own.
        const offering = owned && all.find((other) => other.kind === "ref" && !other.archivedAt && other.mergeDeclined !== targetKey && (other.prOffer?.key ?? other.feature?.prReview) === targetKey && !heldForBranch(other, owned));
        if (review && offering) {
          review.localReview = { targetKey: offering.targetKey, id: identityIn(facts, all, offering).id, comments: (await tx.getDraft(offering.targetKey)).comments.length, ...offering.prOffer?.intoPr ? { intoPr: true } : {}, ...elsewhere(offering) };
        }
        // Kept apart with Keep both: either page names the other, for Review actions' Merge into one review, while
        // neither is archived nor of another branch, as above. `intoPr`: the PR's review began as another folder's, and stays.
        const offers = (folder: ReviewMeta) => folder.kind === "ref" ? folder.prOffer?.key ?? folder.feature?.prReview : undefined;
        const kept = !owned || owned.archivedAt ? undefined : owned.kind === "ref"
          ? owned.mergeDeclined && offers(owned) === owned.mergeDeclined ? all.find((other) => other.targetKey === owned.mergeDeclined && !other.archivedAt && !heldForBranch(owned, other)) : undefined
          : all.find((other) => !other.archivedAt && other.mergeDeclined === targetKey && offers(other) === targetKey && !heldForBranch(other, owned));
        const pr = kept && (owned!.kind === "ref" ? kept : owned!);
        if (review && kept && pr?.number) {
          review.keptApart = { targetKey: kept.targetKey, id: identityIn(facts, all, kept).id, number: pr.number, ...pr.feature ? { intoPr: true } : {}, ...owned!.kind === "pr" ? elsewhere(kept) : {} };
        }
        return { review, guide: await tx.getGuide(targetKey),
          patch: revision === knownRevision ? null : await tx.patch(targetKey), revision,
          ...(diffError ? { diffError } : {}) };
      });
    },
    async getReviewerNotes({ targetKey }) { return await store.getReviewerNotes(targetKey); },
    async saveReviewerNotes({ targetKey, body, revision }) { return await store.saveReviewerNotes(targetKey, body, revision); },

    // Panel: start a review by pasting a GitHub PR URL. The nav panel isn't
    // project-scoped, so the frontend can't reliably supply a projectId —
    // resolve one server-side (prefer the personal project, else the first).
    async startReview({ input }) {
      let projectId: string | undefined;
      try {
        projectId = await personalProjectId(bb);
      } catch {
        return { ok: false, error: "Couldn't resolve a project to run generation." };
      }
      if (!projectId) return { ok: false, error: "No project available to run generation." };
      return createPrReview(deps, { input, projectId });
    },

    // Read
    async listReviews() {
      return { reviews: await listed(), sync: sync.health() };
    },
    async refreshReviews(input) {
      await sync.all(input?.force ?? true);
      return { reviews: await listed(), sync: sync.health() };
    },
    async getChecks({ targetKey }) {
      const m = await store.getReview(targetKey);
      if (!m || m.kind !== "pr" || !m.number) return { bucket: "none", checks: [] };
      const r = await runGh(ghPrChecksJsonArgs(m.number, m.repo));
      const parsed = parseChecks([0, 1, 8].includes(r.code) ? r.stdout : "");
      return { bucket: parsed.bucket, checks: parsed.checks };
    },
    async getCheckFailures({ targetKey }) {
      const review = await store.getReview(targetKey);
      return { failures: review ? await readCheckFailures(runGh, review) : [] };
    },
    async getCheckLog({ targetKey, runId }) {
      const read = await store.exclusive(async (tx) => (await tx.getPreferences()).preferences.knobs.checkFailureActions ? { review: await tx.getReview(targetKey) } : null);
      if (!read) return { ok: false, error: "Asking about a failing check is off in Settings." };
      if (!read.review) return { ok: false, error: "This review no longer exists." };
      return readCheckLog(runGh, read.review, runId);
    },
    async getGeneratedFiles({ targetKey }) {
      const read = await store.exclusive(async (tx) => {
        const review = await tx.getReview(targetKey);
        return review && { review, patch: await tx.patch(targetKey) };
      });
      if (!read) return { files: [] };
      return { files: await readGeneratedFiles({ runGh, runGit, bb }, read.review, changedFiles(read.patch)) };
    },
    async getCodeOwners({ targetKey }) {
      const read = await store.exclusive(async (tx) => {
        const review = await tx.getReview(targetKey);
        return review && { review, patch: await tx.patch(targetKey) };
      });
      if (!read) return { files: [] };
      try { return { files: await reviewOwners(read.review, changedFiles(read.patch)) }; }
      catch (error) { return { files: [], error: error instanceof Error ? error.message : "Couldn’t read CODEOWNERS." }; }
    },
    async getFileContents({ targetKey, file }) {
      const read = await store.exclusive(async (tx) => {
        const review = await tx.getReview(targetKey);
        return review && { review, patch: await tx.patch(targetKey) };
      });
      if (!read) return { ok: false as const, error: "This review no longer exists." };
      const { review } = read;
      const patchFile = splitPatchByFile(read.patch).find((f) => f.path === file);
      if (!patchFile) return { ok: false as const, error: `${file} isn’t in this review’s diff.` };
      return readFileContents({ runGh, runGit, bb }, review, patchFile);
    },

    // Staleness and re-review, and the review's place in the list
    async checkForUpdates({ targetKey }) {
      // The sync records the PR's head when it reads it, at most a minute ago.
      await sync.one(targetKey);
      const { m, localDiffChanges } = await store.exclusive(async (tx) => {
        const m = await tx.getReview(targetKey);
        return { m, localDiffChanges: m?.kind === "ref" && (await tx.getPreferences()).preferences.knobs.localDiffChanges };
      });
      // A local review has no commits to read: its diff, run again, says whether its code changed.
      if (m?.kind === "ref") {
        const changed = localDiffChanges && await localDiffChanged(deps, m);
        return { hasNewCommits: false, ...(changed ? { localChanged: true } : {}) };
      }
      if (!m || m.kind !== "pr" || !m.number || m.archivedAt || !m.latestHeadSha) return { hasNewCommits: false };
      const baseChanged = m.base && m.latestBase && m.latestBase !== m.base ? { baseChanged: { from: m.base, to: m.latestBase } } : {};
      return { hasNewCommits: !!m.headSha && guideBehind(m), current: m.latestHeadSha, ...(m.headSha ? { stored: m.headSha } : {}), ...baseChanged };
    },
    async rereview({ targetKey }) {
      await sync.one(targetKey, true);
      const answered = await store.exclusive(async (tx) => {
        // An archived PR keeps the guide it has; one whose first guide stopped or failed can still build it.
        if ((await tx.getReview(targetKey))?.archivedAt && await tx.getGuide(targetKey)) return { ok: false, error: "This PR is archived. Its guide and conversation are still available." };
        // Reading the PR may have started an automatic rebuild already.
        if ((await tx.getReview(targetKey))?.status === "generating") return { ok: true };
        return null;
      });
      // A rebuild that started since is found, in the turn that would begin the guide.
      return answered ?? rerunReview(deps, targetKey);
    },
    async stopGuide({ targetKey }) {
      if (!(await store.getPreferences()).preferences.knobs.stopGenerating) return { ok: false, error: "Stopping a guide is off in Settings." };
      // No alert either way: you stopped it.
      return await stopGuide(bb, store, targetKey) === "restored" ? { ok: true, restored: true } : { ok: true };
    },
    async updateFeature({ targetKey }) {
      // A folder's review reads its folder on whichever machine it's on; a checkout's runs its diff again.
      if ((await store.getReview(targetKey))?.feature) return updateFolder(deps, targetKey);
      const result = await updateReview(deps, targetKey);
      if (result.ok) changed(targetKey);
      return result;
    },
    async rewriteGuide({ targetKey }) {
      const review = await store.getReview(targetKey);
      // As Update guide's: an archived review keeps its guide, and one being written is for the code as just read.
      if (review?.archivedAt && await store.getGuide(targetKey)) return { ok: false, error: "This review is archived. Its guide and conversation are still available." };
      if (review?.status === "generating") return { ok: true };
      return rerunReview(deps, targetKey);
    },
    async archiveReview({ targetKey, archived }) {
      return store.exclusive(async (tx) => {
        if (!await tx.getReview(targetKey)) return { ok: false, error: "This review no longer exists." };
        await tx.setLifecycle(targetKey, { userArchivedAt: archived ? Date.now() : null });
        changed(targetKey);
        return { ok: true };
      });
    },
    async pinReview({ targetKey, pinned }) {
      return store.exclusive(async (tx) => {
        if (!await tx.getReview(targetKey)) return { ok: false, error: "This review no longer exists." };
        await tx.setLifecycle(targetKey, { pinnedAt: pinned ? Date.now() : null });
        changed(targetKey);
        return { ok: true };
      });
    },
    async moveReview({ targetKey, sectionId }) {
      return store.exclusive(async (tx) => {
        if (!await tx.getReview(targetKey)) return { ok: false, error: "This review no longer exists." };
        // As BB's Move to section does a pinned thread's: out of Pinned, into the section.
        await tx.setLifecycle(targetKey, { sectionId, pinnedAt: null });
        changed(targetKey);
        return { ok: true };
      });
    },
    async needsReviewSection({ recreate }) {
      return { sectionId: await needsSection(bb, recreate) };
    },
    async renameReview({ targetKey, name }) {
      return store.exclusive(async (tx) => {
        const review = await tx.getReview(targetKey);
        if (!review) return { ok: false, error: "This review no longer exists." };
        // No name, or the one it has anyway, goes back to the PR's title or ref.
        await tx.setLifecycle(targetKey, { name: name && name !== defaultName(review) ? name : null });
        changed(targetKey);
        return { ok: true };
      });
    },
    async deleteReview({ targetKey }) {
      const review = await store.getReview(targetKey);
      if (!review) return { ok: true };
      // A guide worker can't be cancelled per review, and an answer in progress is the reviewer's to finish.
      if (review.status === "generating") return { ok: false, error: "Wait for the guide to finish generating, then delete the review." };
      if (review.focusRun?.state === "finding" || review.focusRun?.state === "merging" || hasFocusWorkers(bb, targetKey)) return { ok: false, error: "Wait for the focus run to finish, then delete the review." };
      if (await isAssistantAnswering(bb, store, targetKey)) return { ok: false, error: "Wait for the assistant to finish answering, then delete the review." };
      // Its guide writers too: the current one, and older ones left archived, by their exact title.
      const writers = await pluginThreadsTitled(bb, `${GUIDE_WORKER_TITLE}${targetKey}`).catch((error) => {
        bb.log.warn(`Could not list the guide writers of ${targetKey}: ${String(error)}`);
        return [];
      });
      // Its threads are read in the turn that deletes it, so a thread recorded meanwhile is stopped with them.
      const deleted = await store.exclusive(async (tx) => {
        const run = (await tx.getReview(targetKey))?.focusRun;
        if (run?.state === "finding" || run?.state === "merging" || hasFocusWorkers(bb, targetKey)) return { error: "Wait for the focus run to finish, then delete the review." };
        const writerIds = new Set([await tx.generationWorker(targetKey), ...writers]);
        const threadIds = new Set([await tx.getAssistantThread(targetKey), await tx.getAgentThread(targetKey), ...writerIds]);
        await tx.deleteReview(targetKey);
        // Discovery won't add a PR you deleted back to the list; starting it again does.
        if (review.kind === "pr") await tx.ignoreDiscovery(targetKey);
        return { writerIds, threadIds };
      });
      if ("error" in deleted) return { ok: false, error: deleted.error };
      const { writerIds, threadIds } = deleted;
      await notifications.dismiss(targetKey).catch(() => {});
      changed(targetKey);
      await notifications.forget(targetKey).catch(() => {});
      await forgetBefore(bb.storage.kv, targetKey);
      for (const threadId of threadIds) {
        if (!threadId) continue;
        // A thread a failed stop or delete may leave running is kept to this review, as a replaced agent is.
        let left = false;
        await bb.sdk.threads.stop({ threadId }).catch((error) => { left ||= !isMissingThread(error); });
        await bb.sdk.threads.delete({ threadId, childThreadsConfirmed: false }).catch((error) => {
          if (isMissingThread(error)) return;
          left = true;
          bb.log.warn(`Could not delete review thread ${threadId}: ${String(error)}`);
        });
        if (left) await recordFormerWorker(bb, threadId, targetKey, writerIds.has(threadId) ? "writer" : "assistant");
      }
      return { ok: true };
    },
  } satisfies Partial<RpcHandlers>;
  /** bb review pin and unpin, as bb thread pin and unpin: one review, its pin kept where it was when it's pinned already. */
  async function setPin(pinned: boolean, args: string[], ctx: PluginCliContext, ownReview: string | undefined): Promise<PluginCliResult> {
    if (args.includes("--help") || args.includes("-h")) return { exitCode: 0, stdout: PIN_USAGE };
    const json = args.includes("--json");
    const rest = args.filter((arg) => arg !== "--json");
    const fail = (code: string, message: string, exitCode = 1): PluginCliResult => json
      ? { exitCode, stdout: JSON.stringify({ ok: false, error: { code, message } }) }
      : { exitCode, stderr: message };
    const verb = pinned ? "pin" : "unpin";
    if (rest.length !== 1 || rest[0]!.startsWith("-")) return fail("usage", json ? `Give one review: bb review ${verb} <review> [--json]` : `Give one review.\n${PIN_USAGE}`, 2);
    const denied = await refusedFromAgents(deps, ownReview, ctx.threadId, "A review's own agent can't pin or unpin reviews.");
    if (denied) return fail("refused", denied.stderr, denied.exitCode);
    const given = rest[0]!;
    const facts = await placeFacts(bb, await store.listReviews());
    const named = await reviewNamed(store, bb, given, facts);
    if (!named) return fail("not_found", `No review ${given}. Run \`bb review list\` for their ids, or start one with \`bb review <pr-url | git-ref>\`.`);
    if ("ambiguous" in named) return fail("ambiguous", named.ambiguous);
    const key = named.targetKey;
    const done = await store.exclusive(async (tx) => {
      const review = await tx.getReview(key);
      if (!review) return { gone: true as const };
      const { preferences } = await tx.getPreferences();
      const already = pinned ? !!review.pinnedAt : !review.pinnedAt;
      // As the Pin in a review's menu: not for a review in Archive, which BB's list doesn't show.
      if (pinned && !already) {
        const turn = await sync.turnOf(review, undefined, turnOptions(preferences));
        if (turn.group === "archive") return { archived: turn.reason === "archived", label: turn.label, review };
      }
      if (!already) await tx.setLifecycle(key, { pinnedAt: pinned ? Date.now() : null });
      const now = (await tx.getReview(key)) ?? review;
      return { already, review: now, id: identityIn(facts, await tx.listReviews(), now).id, shown: preferences.threadListReviews };
    });
    if ("gone" in done) return fail("not_found", `No review ${given}: it was deleted.`);
    if ("archived" in done) {
      const id = identityIn(facts, await store.listReviews(), done.review).id;
      return fail("archived", done.archived
        ? `Review ${id} (${key}) is archived. Bring it back with \`bb review ${key}\`, then pin it.`
        : `Review ${id} (${key}) is in Archive (${done.label}), so it can't be pinned.`);
    }
    if (!done.already) changed(key);
    const pinnedAt = done.review.pinnedAt ?? null;
    if (json) return { exitCode: 0, stdout: JSON.stringify({ ok: true, review: key, id: done.id, pinnedAt, [pinned ? "alreadyPinned" : "alreadyUnpinned"]: done.already }) };
    const hidden = pinned && !done.shown ? " Show reviews in the thread list is off in Review settings, so BB's list shows it once that's on." : "";
    return { exitCode: 0, stdout: `Review ${done.id} (${key}) ${done.already ? `was already ${verb}ned` : `${verb}ned`}.${hidden}` };
  }

  /** bb review move, as Move to section ›: into a BB section or Threads, out of Pinned; --clear puts it back where it goes by itself. */
  async function setSection(args: string[], ctx: PluginCliContext, ownReview: string | undefined): Promise<PluginCliResult> {
    if (args.includes("--help") || args.includes("-h")) return { exitCode: 0, stdout: MOVE_USAGE };
    const json = args.includes("--json");
    const clear = args.includes("--clear");
    const rest = args.filter((arg) => arg !== "--json" && arg !== "--clear");
    const fail = (code: string, message: string, exitCode = 1): PluginCliResult => json
      ? { exitCode, stdout: JSON.stringify({ ok: false, error: { code, message } }) }
      : { exitCode, stderr: message };
    if (rest.length !== (clear ? 1 : 2) || rest.some((arg) => arg.startsWith("-"))) {
      return fail("usage", json ? "Give one review and one section, or --clear: bb review move <review> <section-id | section-name | threads> | --clear [--json]" : `Give one review and one section, or --clear.\n${MOVE_USAGE}`, 2);
    }
    const denied = await refusedFromAgents(deps, ownReview, ctx.threadId, "A review's own agent can't move reviews.");
    if (denied) return fail("refused", denied.stderr, denied.exitCode);
    const [given, target] = rest as [string, string | undefined];
    let sectionId: string | null = null;
    let sectionName = "its own place";
    if (target === "threads") [sectionId, sectionName] = ["threads", "Threads"];
    else if (target !== undefined) {
      let sections: Awaited<ReturnType<typeof bb.sdk.threadSections.list>>;
      try { sections = await bb.sdk.threadSections.list(); }
      catch (error) { return fail("unavailable", `Couldn't read BB's sections: ${String(error)}`); }
      const byId = sections.find((section) => section.id === target);
      const byName = byId ? [byId] : sections.filter((section) => section.name === target);
      const known = [...sections.map((section) => `${JSON.stringify(section.name)} (${section.id})`), "threads"].join(", ");
      if (!byName.length) return fail("not_found", `No section ${target}. Sections: ${known}.`);
      if (byName.length > 1) return fail("ambiguous", `${byName.length} sections are named ${JSON.stringify(target)}: give one's id: ${byName.map((section) => section.id).join(", ")}.`);
      [sectionId, sectionName] = [byName[0]!.id, byName[0]!.name];
    }
    const facts = await placeFacts(bb, await store.listReviews());
    const named = await reviewNamed(store, bb, given, facts);
    if (!named) return fail("not_found", `No review ${given}. Run \`bb review list\` for their ids, or start one with \`bb review <pr-url | git-ref>\`.`);
    if ("ambiguous" in named) return fail("ambiguous", named.ambiguous);
    const key = named.targetKey;
    const done = await store.exclusive(async (tx) => {
      const review = await tx.getReview(key);
      if (!review) return { gone: true as const };
      // As Move to section › in a review's menu: not for a review in Archive, which BB's list doesn't show.
      const turn = await sync.turnOf(review, undefined, turnOptions((await tx.getPreferences()).preferences));
      if (turn.group === "archive") return { archived: turn.reason === "archived", label: turn.label, review };
      const already = (review.sectionId ?? null) === sectionId && !review.pinnedAt;
      if (!already) await tx.setLifecycle(key, { sectionId, pinnedAt: null });
      return { already, review, id: identityIn(facts, await tx.listReviews(), review).id };
    });
    if ("gone" in done) return fail("not_found", `No review ${given}: it was deleted.`);
    if ("archived" in done) {
      const id = identityIn(facts, await store.listReviews(), done.review).id;
      return fail("archived", done.archived
        ? `Review ${id} (${key}) is archived. Bring it back with \`bb review ${key}\`, then move it.`
        : `Review ${id} (${key}) is in Archive (${done.label}), so it can't be moved.`);
    }
    if (!done.already) changed(key);
    if (json) return { exitCode: 0, stdout: JSON.stringify({ ok: true, review: key, id: done.id, sectionId, alreadyThere: done.already }) };
    return { exitCode: 0, stdout: `Review ${done.id} (${key}) ${done.already ? "was already in" : "moved to"} ${sectionName}.` };
  }

  const commands = {
    pin: (args, ctx, ownReview) => setPin(true, args, ctx, ownReview),
    move: (args, ctx, ownReview) => setSection(args, ctx, ownReview),
    unpin: (args, ctx, ownReview) => setPin(false, args, ctx, ownReview),
    async list(args, ctx, ownReview) {
      if (!(await store.getPreferences()).preferences.knobs.reviewCommandInThreads) return runReviewCommand(deps, ["list", ...args], ctx, ownReview);
      if (ownReview !== undefined) return { exitCode: 2, stderr: NOT_LISTED };
      const agents = new Map((await store.listAssistantThreads()).map(({ targetKey, threadId }) => [targetKey, threadId]));
      // Section names for the list's "· in <section>", read only when a review is in a BB section; if reading them fails, the list shows section ids.
      const reviews = await listed();
      const sections = reviews.some((review) => review.sectionId && review.sectionId !== "threads") ? await (async () => bb.sdk.threadSections.list())().catch(() => []) : [];
      return runListCommand(reviews, args, agents, new Map(sections.map((section) => [section.id, section.name])));
    },
  } satisfies Subcommands;
  return { handlers, commands };
}
