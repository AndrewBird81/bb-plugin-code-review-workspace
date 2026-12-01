// A review's implementation thread, its main thread, for agents and the page: `bb review thread` shows it, sets it,
// starts a new one (New implementation agent, with a handoff, or a fork), and detaches it; the review agent's
// set_main_thread, start_main_thread and send_message do the same in a turn the reviewer started; and the RPCs the
// page's picker and forms use (mainThreadInfo, detachMainThread, sendMessage, searchThreads, newThreadPlan).
import type { PluginCliContext, PluginCliResult } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { detachMainThread, freshPlace, mainThreadLink, sendMessage, setMainThread, startMainThread, toJoinedFolder, type StartOptions } from "./loop";
import { fixerPlace } from "./own-pr";
import { usesFixer } from "../lib/fixer";
import { assistantReview, mergedAway } from "./draft-comments";
import { draftsOut } from "./fix-tally";
import { commentsOut, reported } from "../lib/fixes";
import { standingOf } from "../lib/review-status";
import { turnOptions } from "./turn-signals";
import { isOwnChange, theirPr, type ExecutionChoice } from "./fix-handoff";
import { listMachines } from "./machines";
import { homeShort } from "./feature-review";
import { refusedFromAgents } from "./relays";
import { reviewNamed } from "./targets";
import { ONLY_WITH_THESE_TOOLS } from "./review-agent-tools";
import { failed, type RpcHandlers, type ServeDeps, type Subcommands } from "./server-modules";
import type { ReviewMeta } from "./store";

export const THREAD_USAGE = [
  "usage: bb review thread <review> [--json]",
  "       bb review thread set <review> <thread-id|self>",
  "       bb review thread new <review> [--brief <text>] [--machine <id|name>] [--provider <id>] [--model <id>] [--effort <level>] [--fork] [--with-open-comments] [--json]",
  "       bb review thread detach <review>",
  "",
  "A review's implementation thread, its main thread: where Send, Send now and the review agent's sends go. Opening a",
  "review with `bb review <PR|ref>` doesn't link the thread that ran it; set does, as bare `bb review` in a folder does.",
  "  (show)   its id, title, state (open, archived, gone), machine, folder and who set it; the threads before it;",
  "           the comments sent and not reported yet; and the thread the review waits on",
  "  set      make <thread-id>, or this thread (self), the main thread; the one before is kept",
  "  new      start a thread where a fresh one goes (the review's folder, or for a PR with none, a new worktree at",
  "           its head) on Settings' Implementation agent, else the project's defaults, and make it the main thread.",
  "           With a main thread already, it's handed over: told the old thread, and the comments out with it, which",
  "           it reports on now. The old thread stays, unarchived. Prints {threadId,title,environmentId,machine}.",
  "    --brief               what it's to do; several lines too, as --brief \"$(cat brief.md)\". --brief-stdin",
  "                          takes one piped line, up to 16 KiB",
  "    --machine             a machine by id or name, for a thread in a new worktree",
  "    --provider/--model/--effort   the agent, over the Implementation agent",
  "    --fork                fork the main thread instead, which keeps what it knows, its agent and machine, and",
  "                          costs more; it takes none of --machine, --provider, --model or --effort",
  "    --with-open-comments  send the draft's open comments with it, each with an id to report on",
  "  detach   leave the review with no main thread; the one it had is kept",
  "  <review> the review's id (api:feat-x, web#12), a PR's URL, owner/repo#n, or its key",
].join("\n");

const usage = (problem: string): PluginCliResult => ({ exitCode: 2, stderr: `${problem}\n${THREAD_USAGE}` });
const fail = (stderr: string, exitCode = 1): PluginCliResult => ({ exitCode, stderr });
const error = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);

/** What `bb review thread` shows and mainThreadInfo returns. */
export interface MainThreadInfo {
  review: string;
  mainThreadId: string | null;
  title: string | null;
  state: "open" | "archived" | "gone" | null;
  machine: string | null;
  folder: string | null;
  setBy: string | null;
  implementers: Array<{ threadId: string; title: string | null; until: number | null }>;
  /** The ids of the comments sent and not reported yet. */
  openSends: string[];
  waitsOnThreadId: string | null;
}

/** How many threads each of the picker's groups lists. */
const GROUP_LIMIT = 50;
/** How long the picker keeps machines and projects. */
const CACHE_MS = 30_000;

/** A thread as BB lists or finds it, as much as the picker reads. */
type Row = { id: string; title: string | null; titleFallback: string | null; projectId: string; environmentId?: string | null; environmentPath?: string | null; environmentHostId?: string | null; environmentBranchName?: string | null; status: string; archivedAt: number | null; deletedAt?: number | null; visibility?: string };

/** `read`'s answer, kept CACHE_MS; a failure answers `fallback` and isn't kept. */
function shortCache<T>(read: () => Promise<T>, fallback: T): () => Promise<T> {
  let kept: { at: number; value: Promise<T> } | null = null;
  return () => {
    if (kept && Date.now() - kept.at < CACHE_MS) return kept.value;
    const value = read().catch(() => { kept = null; return fallback; });
    kept = { at: Date.now(), value };
    return value;
  };
}

export function register(deps: ServeDeps) {
  const { bb, store, sync, changed, classify } = deps;
  const sendOn = async () => (await store.getPreferences()).preferences.knobs.sendToThread;
  const off = "Send to thread is off in Review settings. Turn on Send comments to the main thread there first.";
  // The picker asks as you type: machines and projects change rarely, so they're kept a short while.
  const cachedMachines = shortCache(() => listMachines(bb), []);
  const cachedProjects = shortCache(() => bb.sdk.projects.list({ includePersonal: true }), []);

  async function info(targetKey: string): Promise<MainThreadInfo | null> {
    const read = await store.exclusive(async (tx) => {
      const review = await tx.getReview(targetKey);
      if (!review) return null;
      const out = commentsOut(await draftsOut(tx, review), review.threadSends).filter((comment) => !reported(comment.claim)).map((comment) => comment.id);
      return { review, out, options: turnOptions((await tx.getPreferences()).preferences) };
    });
    if (!read) return null;
    const { review, out, options } = read;
    const link = await mainThreadLink(deps, targetKey).catch(() => null);
    const main = (await store.getReview(targetKey))?.mainThread ?? review.mainThread ?? null;
    const env = main?.environmentId ? await (async () => bb.sdk.environments.get({ environmentId: main.environmentId! }))().catch(() => null) : null;
    const titleOf = async (threadId: string) => bb.sdk.threads.get({ threadId }).then((thread) => thread.title ?? thread.titleFallback ?? null, () => null);
    const turn = await sync.turnOf(review, Date.now(), options);
    return {
      review: targetKey,
      mainThreadId: main?.threadId ?? null,
      title: link?.title ?? null,
      // What BB said; null when it couldn't say, never a guess.
      state: link?.threadId === main?.threadId ? link?.state ?? null : null,
      machine: link?.machine ?? null,
      folder: env?.path ? homeShort(env.path) : null,
      // Unknown for a main thread linked before it was recorded.
      setBy: main?.setBy ?? null,
      implementers: await Promise.all([...review.implementers ?? []].reverse().map(async (thread) => ({ threadId: thread.threadId, title: await titleOf(thread.threadId), until: thread.until ?? null }))),
      openSends: out,
      waitsOnThreadId: standingOf(review, turn).thread,
    };
  }

  /** A machine by its id or name; or why none, naming the ones there are. */
  async function machineOf(given: string): Promise<{ hostId: string } | { error: string }> {
    const machines = await listMachines(bb).catch(() => []);
    const found = machines.find((machine) => machine.hostId === given || machine.name.toLowerCase() === given.toLowerCase());
    if (found) return { hostId: found.hostId };
    const online = machines.filter((machine) => machine.connected).map((machine) => machine.name);
    return { error: `No machine ${given}. ${online.length ? `Pass one of ${online.join(", ")} to --machine.` : "No machine is online: wake one, then try again."}` };
  }

  async function resolve(given: string | undefined): Promise<ReviewMeta | PluginCliResult> {
    if (!given || given.startsWith("-")) return usage("Give the review.");
    const review = await reviewNamed(store, bb, given);
    if (!review) return fail(`No review ${given}. Run \`bb review list\` for their ids.`);
    if ("ambiguous" in review) return fail(review.ambiguous);
    return review;
  }

  async function show(args: string[]): Promise<PluginCliResult> {
    const json = args.includes("--json");
    const rest = args.filter((arg) => arg !== "--json");
    if (rest.length !== 1) return usage("Give one review.");
    const review = await resolve(rest[0]);
    if ("exitCode" in review) return review;
    const shown = (await info(review.targetKey))!;
    if (json) return { exitCode: 0, stdout: JSON.stringify(shown) };
    const lines = shown.mainThreadId
      ? [`Main thread of ${review.targetKey}: ${shown.mainThreadId}${shown.title ? ` ${JSON.stringify(shown.title)}` : ""} · ${shown.state}${shown.machine ? ` · on ${shown.machine}` : ""}${shown.folder ? ` in ${shown.folder}` : ""} · set by ${shown.setBy}`]
      : [`${review.targetKey} has no main thread. Link one with \`bb review thread set ${review.targetKey} <thread-id|self>\`, or start one with \`bb review thread new ${review.targetKey}\`.`];
    if (shown.implementers.length) lines.push(`Before it: ${shown.implementers.map((thread) => `${thread.threadId}${thread.title ? ` ${JSON.stringify(thread.title)}` : ""}`).join(", ")}`);
    if (shown.openSends.length) lines.push(`Sent, not reported yet: ${shown.openSends.join(", ")}`);
    if (shown.waitsOnThreadId) lines.push(`The review waits on ${shown.waitsOnThreadId}.`);
    return { exitCode: 0, stdout: lines.join("\n") };
  }

  async function set(args: string[], ctx: PluginCliContext): Promise<PluginCliResult> {
    if (args.length !== 2) return usage("Give the review and the thread's id, or self.");
    const review = await resolve(args[0]);
    if ("exitCode" in review) return review;
    const threadId = args[1] === "self" ? ctx.threadId : args[1];
    if (!threadId) return fail("This shell has no bb thread (BB_THREAD_ID isn't set), so self names none. Pass the thread's id.");
    const done = await setMainThread(deps, review.targetKey, threadId, "cli");
    return done.ok ? { exitCode: 0, stdout: `${threadId} is ${review.targetKey}'s main thread now: Sends go there.` } : fail(done.error!);
  }

  async function startNew(args: string[]): Promise<PluginCliResult> {
    const positional: string[] = [];
    const values: Record<string, string> = {};
    const flags = new Set<string>();
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith("--")) { positional.push(arg); continue; }
      const name = arg.slice(2);
      if (name === "fork" || name === "with-open-comments" || name === "json") { flags.add(name); continue; }
      if (name === "brief-file") return usage("bb gives a plugin no stdin, so --brief-file can't read it. Pass the file's text with --brief \"$(cat brief.md)\", or pipe one line (up to 16 KiB) with --brief-stdin.");
      if (!["brief", "machine", "provider", "model", "effort"].includes(name)) return usage(`thread new doesn't take ${arg}.`);
      if (values[name] !== undefined) return usage(`${arg} is given twice.`);
      if (i + 1 >= args.length) return usage(`${arg} needs a value.`);
      values[name] = args[++i]!;
    }
    if (positional.length !== 1) return usage("Give one review.");
    const review = await resolve(positional[0]);
    if ("exitCode" in review) return review;
    const choice: ExecutionChoice = { ...values.provider ? { providerId: values.provider } : {}, ...values.model ? { model: values.model } : {}, ...values.effort ? { reasoningLevel: values.effort } : {} };
    if (values.machine) {
      const machine = await machineOf(values.machine);
      if ("error" in machine) return fail(machine.error);
      choice.hostId = machine.hostId;
    }
    const started = await startMainThread(deps, review.targetKey, { brief: values.brief, choice, fork: flags.has("fork"), withOpenComments: flags.has("with-open-comments"), setBy: "cli" });
    if (!started.ok) return fail(started.error);
    const body = { threadId: started.threadId, title: started.title, environmentId: started.environmentId, machine: started.machine };
    return { exitCode: 0, stdout: flags.has("json") ? JSON.stringify(body) : `Started ${started.threadId}${started.title ? ` ${JSON.stringify(started.title)}` : ""}${started.machine ? ` on ${started.machine}` : ""}: ${review.targetKey}'s main thread now.\n${JSON.stringify(body)}` };
  }

  async function detach(args: string[]): Promise<PluginCliResult> {
    if (args.length !== 1) return usage("Give one review.");
    const review = await resolve(args[0]);
    if ("exitCode" in review) return review;
    const done = await detachMainThread(deps, review.targetKey);
    return done.ok ? { exitCode: 0, stdout: `${review.targetKey} has no main thread now; the one it had is kept.` } : fail(done.error!);
  }

  const commands = {
    async thread(args, ctx, ownReview) {
      if (args.includes("--help") || args.includes("-h")) return { exitCode: 0, stdout: THREAD_USAGE };
      const [action, ...rest] = args;
      const changes = action === "set" || action === "new" || action === "detach";
      // The review's own agent has its tools for this; a thread it started acts for no one.
      const denied = await refusedFromAgents(deps, ownReview, ctx.threadId, "A review's own agent uses set_main_thread and start_main_thread, not bb review thread.");
      if (denied) return denied;
      if (changes && !await sendOn()) return fail(off);
      if (action === "set") return set(rest, ctx);
      if (action === "new") return startNew(rest);
      if (action === "detach") return detach(rest);
      return show(args);
    },
  } satisfies Subcommands;

  const handlers = {
    async mainThreadInfo({ targetKey }) {
      const shown = await info(targetKey);
      if (!shown) throw new Error("This review no longer exists.");
      return shown;
    },
    async detachMainThread({ targetKey }) {
      if (!await sendOn()) return { ok: false, error: off };
      return detachMainThread(deps, targetKey);
    },
    async sendMessage({ targetKey, text, force }) {
      if (!await sendOn()) return { ok: false, warning: off, offers: [] };
      try {
        return await sendMessage(deps, targetKey, text, force);
      } catch (failure) {
        return { ok: false, warning: error(failure), offers: [] };
      }
    },
    async searchThreads({ query, includeArchived = false, allProjects = false, targetKey, groups }) {
      const review = targetKey ? await store.getReview(targetKey) : null;
      const projectId = review?.projectId;
      const [machines, projects] = await Promise.all([cachedMachines(), cachedProjects()]);
      const hidden = new Set([...(await store.listAssistantThreads()).map((agent) => agent.threadId), ...(await store.listGenerationWorkers()).map((writer) => writer.workerId)]);
      const text = query.trim();
      // One search answers every group: BB's search gives active and archived results apart.
      const found = text ? await bb.sdk.threads.search({ query: text }) : null;
      const searched = (archived: boolean) => (found ? archived ? found.archived.results : found.active.results : []).map((result) => result.thread as Row);
      const usable = (row: Row) => !row.deletedAt && row.visibility !== "hidden" && !hidden.has(row.id);
      const shape = (row: Row) => ({
        id: row.id, title: row.title ?? row.titleFallback ?? null,
        project: projects.find((project) => project.id === row.projectId)?.name ?? null, projectId: row.projectId,
        folder: row.environmentPath ? homeShort(row.environmentPath) : null,
        machine: machines.find((machine) => machine.hostId === row.environmentHostId)?.name ?? null,
        status: row.status, archived: !!row.archivedAt,
        ...review ? { linked: linked.get(row.id) ?? null, here: here(row) } : {},
      });
      // The threads the review records, its main thread and those before it, whatever project they're in now: a review
      // that moved project still lists them. A query keeps those whose title has it.
      const linked = new Map<string, "main" | "before">();
      if (review?.mainThread) linked.set(review.mainThread.threadId, "main");
      for (const before of [...review?.implementers ?? []].reverse()) if (!linked.has(before.threadId)) linked.set(before.threadId, "before");
      const branch = review?.feature?.branch ?? review?.head ?? null;
      const here = (row: Row) => !!review && (!!review.feature && !review.feature.folderGone && row.environmentId === review.feature.environmentId || !!branch && row.environmentBranchName === branch);
      /** Each group capped on its own, so one never crowds out another. */
      const cap = (rows: Row[]) => [...new Map(rows.filter(usable).map((row) => [row.id, row])).values()].slice(0, GROUP_LIMIT);
      async function near(archivedToo: boolean): Promise<Row[]> {
        const rows = text ? [...searched(false), ...archivedToo ? searched(true) : []]
          : [...await bb.sdk.threads.list({ limit: GROUP_LIMIT, ...projectId && !allProjects ? { projectId } : {} }) as Row[], ...archivedToo ? await bb.sdk.threads.list({ limit: GROUP_LIMIT, archived: true, ...projectId && !allProjects ? { projectId } : {} }) as Row[] : []];
        const recorded: Row[] = [];
        for (const id of linked.keys()) {
          let thread = rows.find((row) => row.id === id) ?? await bb.sdk.threads.get({ threadId: id }).then((got) => got as unknown as Row, () => null);
          // A thread read on its own names its folder, not its machine.
          if (thread?.environmentId && thread.environmentHostId === undefined) {
            const env = await (async () => bb.sdk.environments.get({ environmentId: thread!.environmentId! }))().catch(() => null);
            thread = { ...thread, environmentHostId: env?.hostId ?? null, environmentPath: thread.environmentPath ?? env?.path ?? null };
          }
          if (!thread || thread.deletedAt || (thread.archivedAt && !archivedToo && linked.get(id) !== "main")) continue;
          const title = thread.title ?? thread.titleFallback ?? "";
          if (text && !title.toLowerCase().includes(text.toLowerCase()) && !rows.some((row) => row.id === id)) continue;
          recorded.push(thread);
        }
        const listed = rows.filter((row) => allProjects || !projectId || row.projectId === projectId);
        // The recorded ones aren't capped away: they come first, and the cap is the rest's.
        return [...recorded, ...cap(listed.filter((row) => !linked.has(row.id)))];
      }
      /** Other projects' active threads, the review's own project left out before the cap. */
      async function others(): Promise<Row[]> {
        const rows = text ? searched(false) : await bb.sdk.threads.list({ limit: GROUP_LIMIT * 4 }) as Row[];
        return cap(rows.filter((row) => !row.archivedAt && (!projectId || row.projectId !== projectId)));
      }
      /** Archived threads only, from any project. */
      async function archived(): Promise<Row[]> {
        const rows = text ? searched(true) : await bb.sdk.threads.list({ limit: GROUP_LIMIT, archived: true }) as Row[];
        return cap(rows.filter((row) => !!row.archivedAt));
      }
      if (!groups) return { threads: (await near(includeArchived)).map(shape) };
      const asked = new Set(groups);
      const [nearRows, otherRows, archivedRows] = await Promise.all([asked.has("near") ? near(false) : null, asked.has("others") ? others() : null, asked.has("archived") ? archived() : null]);
      return {
        threads: (nearRows ?? []).map(shape),
        groups: { ...nearRows ? { near: nearRows.map(shape) } : {}, ...otherRows ? { others: otherRows.map(shape) } : {}, ...archivedRows ? { archived: archivedRows.map(shape) } : {} },
      };
    },
    async newThreadPlan({ targetKey }) {
      const review = await store.getReview(targetKey);
      if (!review) throw new Error("This review no longer exists.");
      const place = freshPlace(review);
      const fixer = usesFixer(review);
      let hostId: string | null = review.feature && !fixer ? review.feature.hostId : null;
      let machine: string | null = review.feature && !fixer ? review.feature.machine : null;
      let where = place.said;
      let problem: string | null = null;
      // A worktree at the PR's head: its machine is yours to choose. Its head not known yet, the thread starts where
      // a fresh one goes instead, as startMainThread does.
      let chooseMachine = false;
      const { implementationAgent } = (await store.getPreferences()).preferences;
      if (fixer) {
        try {
          const found = await fixerPlace(bb, store, review);
          if (found) {
            ({ hostId, machine, said: where } = found);
            chooseMachine = true;
            // As implementationExecution places it: the Implementation agent's machine over the one fixerPlace found.
            const agentHost = implementationAgent?.hostId;
            if (agentHost && agentHost !== hostId) {
              const name = (await cachedMachines()).find((known) => known.hostId === agentHost)?.name ?? null;
              where = found.machine ? where.replace(` on ${found.machine}`, name ? ` on ${name}` : "") : where;
              hostId = agentHost;
              machine = name;
            }
          }
        } catch (failure) { problem = error(failure); }
      }
      const defaults = implementationAgent ?? (review.projectId ? await bb.sdk.projects.defaultExecutionOptions({ projectId: review.projectId }).catch(() => null) : null);
      const main = review.mainThread;
      const oldTitle = main ? await bb.sdk.threads.get({ threadId: main.threadId }).then((thread) => thread.title ?? thread.titleFallback ?? null, () => null) : null;
      const open = (await store.getDraft(targetKey)).comments.filter((comment) => (!comment.state || comment.state === "open") && comment.file).length;
      const own = await isOwnChange(review).catch(() => false);
      const pr = review.kind === "pr" && review.number ? `PR #${review.number}${review.repo ? ` in ${review.repo}` : ""}` : null;
      const brief = pr
        ? `Take over ${pr}${review.title ? `, “${review.title}”` : ""}: read the PR, its description and any ticket it links, and come up to speed. Then wait for my comments.`
        : "Work on this review’s changes: read what’s changed so far, and come up to speed. Then wait for my comments.";
      return {
        brief, where, hostId, machine, chooseMachine, problem,
        agent: defaults ? { providerId: defaults.providerId, model: defaults.model, reasoningLevel: defaults.reasoningLevel } : null,
        openComments: open, letPush: !!review.letPush, theirs: !own && !toJoinedFolder(review) ? theirPr(review) : null,
        old: main ? { threadId: main.threadId, title: oldTitle } : null,
      };
    },
  } satisfies Partial<RpcHandlers>;

  /** A review-agent tool's start: its review, the knobs, a turn the reviewer started; or why it does nothing. */
  async function gate(threadId: string, what: string): Promise<{ targetKey: string; review: ReviewMeta; turn: Awaited<ReturnType<typeof classify>> } | { refused: ReturnType<typeof failed> }> {
    const targetKey = await store.exclusive((tx) => assistantReview(tx, threadId));
    if (!targetKey) return { refused: failed("This conversation is no longer a review's assistant.") };
    const away = await mergedAway(store, targetKey);
    if (away) return { refused: failed(away) };
    const { knobs } = (await store.getPreferences()).preferences;
    if (!knobs.reviewAgentActs) return { refused: failed(`Settings has the review agent only draft now, so nothing was ${what}. Suggest it in your reply.`) };
    if (!knobs.sendToThread) return { refused: failed(`Send to thread is off in Review settings, so nothing was ${what}. The reviewer can turn it on there.`) };
    const turn = await classify(threadId).catch(() => ({ asking: "unattended" as const, message: null }));
    if (turn.asking === "unattended") return { refused: failed(`Nothing was ${what}: no one asked for it in this turn, and a turn the reviewer didn't start never links or starts threads. Suggest it in your reply.`) };
    const review = await store.getReview(targetKey);
    if (!review) return { refused: failed("This review no longer exists.") };
    return { targetKey, review, turn };
  }
  const note = async (targetKey: string, text: string, turn: { asking: "direct" | "relayed" | "unattended"; message: { senderThreadId?: string | null } | null }) => {
    const from = turn.message?.senderThreadId ?? null;
    await store.exclusive(async (tx) => {
      const now = await tx.getReview(targetKey);
      if (now) await tx.setLifecycle(targetKey, { activity: [...now.activity ?? [], { at: Date.now(), text, asking: turn.asking, ...from ? { from } : {} }] });
    });
    changed(targetKey);
  };
  /** Someone else's PR asks first, as send_now does. */
  const theirs = async (review: ReviewMeta, force: boolean | undefined, tool: string) =>
    !force && !(await isOwnChange(review) || toJoinedFolder(review)) ? { content: [{ type: "text" as const, text: `Not done yet. ${theirPr(review)} Tell the reviewer, and call ${tool} again with force: true only if they say so.` }] } : null;

  bb.agents.registerTool({
    name: "set_main_thread",
    description: "Make one of the reviewer's threads this review's main thread, the implementation thread its Sends go to. The one before is kept.",
    instructions: `When the reviewer asks you to send this review's comments to a thread of theirs, link it with set_main_thread. If it refuses, tell the reviewer what it says to do. In a turn the reviewer didn't start, it does nothing: suggest it instead. ${ONLY_WITH_THESE_TOOLS}`,
    parameters: z.object({
      threadId: z.string().min(1).describe("The thread's id, as thr_…"),
      force: z.boolean().optional().describe("On someone else's PR, past the warning, once the reviewer says so."),
    }),
    execute: async ({ threadId: target, force }, { threadId }) => {
      const start = await gate(threadId, "linked");
      if ("refused" in start) return start.refused;
      const warned = await theirs(start.review, force, "set_main_thread");
      if (warned) return warned;
      const done = await setMainThread(deps, start.targetKey, target, "agent");
      if (!done.ok) return failed(`Not linked: ${done.error}`);
      await note(start.targetKey, `Linked ${target} as the main thread`, start.turn);
      return `${target} is the review's main thread now: Sends go there. Tell the reviewer.`;
    },
  });

  bb.agents.registerTool({
    name: "start_main_thread",
    description: "Start a new implementation thread for this review and make it the main thread: in the review's folder, or for a PR with none, a new worktree at its head. With a main thread already, it takes over, told the old thread and the comments out with it. Use it for \"come up to speed on this PR\" too.",
    instructions: `When the reviewer asks for a thread to work on the change, or a new one to take over, call start_main_thread with a brief of what they asked: no comment or line is needed. machine, provider, model and effort override Settings' Implementation agent; fork forks the main thread instead, which keeps what it knows, its agent and machine, and costs more: don't pass machine, provider, model or effort with it. In a turn the reviewer didn't start, it does nothing: suggest it instead. ${ONLY_WITH_THESE_TOOLS}`,
    parameters: z.object({
      brief: z.string().trim().max(20_000).optional().describe("What the thread is to do, in the reviewer's terms."),
      machine: z.string().max(200).optional().describe("A machine's id or name, for a thread in a new worktree."),
      provider: z.string().max(200).optional(),
      model: z.string().max(200).optional(),
      effort: z.string().max(200).optional(),
      fork: z.boolean().optional().describe("Fork the main thread instead of starting fresh."),
      force: z.boolean().optional().describe("On someone else's PR, past the warning, once the reviewer says so."),
    }),
    execute: async ({ brief, machine, provider, model, effort, fork, force }, { threadId }) => {
      const start = await gate(threadId, "started");
      if ("refused" in start) return start.refused;
      const warned = await theirs(start.review, force, "start_main_thread");
      if (warned) return warned;
      const choice: ExecutionChoice = { ...provider ? { providerId: provider } : {}, ...model ? { model } : {}, ...effort ? { reasoningLevel: effort } : {} };
      if (machine) {
        const found = await machineOf(machine);
        if ("error" in found) return failed(`Not started: ${found.error}`);
        choice.hostId = found.hostId;
      }
      const options: StartOptions = { ...brief ? { brief } : {}, choice, fork: !!fork, setBy: "agent", from: "agent" };
      const started = await startMainThread(deps, start.targetKey, options);
      if (!started.ok) return failed(`Not started: ${started.error}`);
      await note(start.targetKey, `Started ${started.title ?? started.threadId} as the main thread${fork ? ", a fork" : ""}`, start.turn);
      return `Started @thread:${started.threadId}${started.machine ? ` on ${started.machine}` : ""}, the review's main thread now. Tell the reviewer.`;
    },
  });

  bb.agents.registerTool({
    name: "send_message",
    description: "Send free text to the review's main thread, after its current turn if it's busy. No comment is needed, and nothing is reported on.",
    instructions: `When the reviewer asks you to tell the implementation thread something that isn't a draft comment, send it with send_message. With no main thread, it says so: offer start_main_thread. In a turn the reviewer didn't start, it sends nothing: suggest it instead. ${ONLY_WITH_THESE_TOOLS}`,
    parameters: z.object({
      text: z.string().trim().min(1).max(20_000),
      force: z.boolean().optional().describe("On someone else's PR, past the warning, once the reviewer says so."),
    }),
    execute: async ({ text, force }, { threadId }) => {
      const start = await gate(threadId, "sent");
      if ("refused" in start) return start.refused;
      let sent: Awaited<ReturnType<typeof sendMessage>>;
      try {
        sent = await sendMessage(deps, start.targetKey, text, force, "agent");
      } catch (failure) {
        return failed(`Not sent: ${error(failure)}`);
      }
      if (!sent.ok) return { content: [{ type: "text", text: `Not sent yet. ${sent.warning} Tell the reviewer${sent.offers.includes("start") ? ", and offer to start one with start_main_thread" : ", and call send_message again with force: true only if they say so"}.` }] };
      await note(start.targetKey, `Told ${sent.title ?? "the main thread"} a message`, start.turn);
      return `Sent to ${sent.title ?? "the main thread"}${sent.delivery === "queued" ? ", which is busy: it gets it when its current turn ends" : ""}. Tell the reviewer.`;
    },
  });

  return { handlers, commands };
}
