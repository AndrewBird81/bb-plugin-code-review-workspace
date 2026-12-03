// What BB's thread pages show of the reviews (app.tsx): Review changes in the row above a thread's message box, beside
// BB's own Changed files, and the Review tab beside a thread linked to a review: its id and name, its comments with where
// each stands, the review agent's chat, and Review ↗.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { experimental_DetailRow as DetailRow, experimental_Icon as HostIcon, experimental_usePluginId, ThreadChat, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadContextSegmentInput, ExperimentalThreadContextSegmentProps, ExperimentalThreadInfoProps, ExperimentalThreadRowMetadataProps, ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../src/rpc-contract";
import type { publicContract } from "../src/public-contract";
import type { CommentLocation, Discussion, Draft } from "../src/draft";
import { buildItems, type CommentItem } from "../lib/comments";
import { useReviewLinks } from "../lib/review-links";
import type { ReviewItem } from "../lib/review-state";
import { askToShowComment, askToShowNotPushed } from "../lib/workspace-store";
import { AgentDock } from "./AgentDock";
import { DetachConfirm } from "./MainThreadPicker";
import { SettingsProvider } from "../lib/settings";
import { mainThreadOf, noteThreadEnvironment, threadReview, useFolderStatus, useThreadLinks, type ThreadLinks } from "../lib/thread-links";
import { reviewInView, switchHint } from "../lib/commands";
import { cn } from "../lib/utils";
import { CommentRow } from "./comments/CommentRow";
import { ReviewTitle } from "./ReviewIdChip";
import { TOUCH_CONTROL, TOUCH_TARGET } from "./touch";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";

const comments = (n: number) => `${n} comment${n === 1 ? "" : "s"}`;

/** A review as a thread page shows it, and how many of its comments are open; null until read, and once it's gone. */
function useThreadReview(targetKey: string): { review: ReviewItem; open: number } | null {
  const rpc = useRpc<typeof rpcContract>();
  const [read, setRead] = useState<{ targetKey: string; review: ReviewItem; open: number } | null>(null);
  const load = useCallback(() => {
    rpc.call("threadReview", { targetKey }).then(({ review, open }) => setRead(review ? { targetKey, review: review as ReviewItem, open } : null), () => {});
  }, [rpc, targetKey]);
  useEffect(load, [load]);
  useRealtime(`draft:${targetKey}`, load);
  useRealtime(`review:${targetKey}`, load);
  return read && read.targetKey === targetKey ? read : null;
}

/**
 * Review changes shows while Settings has it on, for a thread linked to a review, as its Review tab is, or whose folder
 * has changes or a review; never on the plugin's own agents' and guide writers' pages.
 */
export function useReviewChangesVisible({ threadId, environment }: ExperimentalThreadContextSegmentInput): boolean {
  const links = useThreadLinks();
  const on = !!links?.reviewChangesLine && !links.agents.includes(threadId);
  const folder = useFolderStatus(on && environment ? environment.id : null);
  const link = on ? threadReview(links, threadId, environment?.id ?? null, folder?.branch) : null;
  // Not in the main thread's chat on its own review's page, as BB draws it in the review's Main thread tab.
  if (link && reviewInView() === link.targetKey) return false;
  return on && (!!link || !!folder?.changes);
}

const SEGMENT = "flex min-h-6 min-w-0 cursor-pointer items-center gap-1.5 overflow-hidden rounded px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** The segment's button: the review's icon, or a spinner while it acts, its words, and ↗ where it goes to the review. */
function SegmentButton({ label, name, title, busy, goes = false, onClick }: { label: string; name?: string; title: string; busy: boolean; goes?: boolean; onClick: () => void }) {
  const pluginId = experimental_usePluginId();
  return (
    // Its words lead its name, for voice control too; the tooltip says what it does.
    <button type="button" onClick={onClick} aria-busy={busy || undefined} aria-label={name} title={title} className={SEGMENT}>
      {busy ? <Icon name="Loading" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
        : <HostIcon name={`${pluginId}/review`} fallback="GitPullRequest" className="size-3.5 shrink-0" aria-hidden />}
      <span className="min-w-0 truncate">{label}</span>
      {goes && <Icon name="ArrowUpRight" className="size-3.5 shrink-0" aria-hidden />}
    </button>
  );
}

/**
 * The folder's review, by how many of its comments are open: "Review · 2 open ↗", or "Review ↗" with none, led by
 * "Main thread · " on the thread that is its main thread. It goes to the review, as Main thread ↗ on the review's page
 * comes back.
 */
function OpenReviewButton({ targetKey, main = false, busy, onClick }: { targetKey: string; main?: boolean; busy: boolean; onClick: () => void }) {
  const open = useThreadReview(targetKey)?.open;
  // The thread is this review's main thread: it gets the review's Sends.
  const lead = main ? "Main thread · " : "";
  return <SegmentButton label={`${lead}${open ? `Review · ${open} open` : "Review"}`} name={open === undefined ? undefined : `${main ? "Main thread of this review. " : ""}${open ? `Review, ${comments(open)} open` : "Review, no comments open"}`}
    title={switchHint("Go to this review")} busy={busy} goes onClick={onClick} />;
}

/**
 * Review changes: "Review · 2 open ↗" for the review the thread's Review tab shows, which goes straight to it; else
 * "Review changes", which does what bb review with no arguments does in the thread: starts the folder's review, or opens
 * it as it is, a live thread there taking over from an archived main thread. No file count: Changed files has one.
 */
export function ReviewChangesSegment({ threadId, environment }: ExperimentalThreadContextSegmentProps) {
  // reviewThreadChanges is in the contract other plugins call it by too.
  const rpc = useRpc<typeof publicContract>();
  const navigate = useBbNavigate();
  const links = useThreadLinks();
  const folder = useFolderStatus(environment?.id ?? null);
  const link = links ? threadReview(links, threadId, environment?.id ?? null, folder?.branch) : null;
  const [busy, setBusy] = useState(false);
  const show = (targetKey: string) => navigate.toPluginPanel("review", { subPath: targetKey });
  async function go() {
    if (busy) return;
    setBusy(true);
    try {
      const started = await rpc.call("reviewThreadChanges", { threadId });
      if (started.ok && started.targetKey) {
        // The folder joined its PR's review: its changes not on GitHub yet are that review's Not pushed yet.
        if (started.joined) askToShowNotPushed(started.targetKey);
        show(started.targetKey);
      }
      else toast.error(started.error ?? "Couldn’t start the review. Try again.");
    } catch {
      toast.error("Couldn’t reach Code Review Workspace to start the review. Try again.");
    } finally { setBusy(false); }
  }
  if (link) return <OpenReviewButton targetKey={link.targetKey} main={link.main === threadId} busy={false} onClick={() => show(link.targetKey)} />;
  return <SegmentButton label={busy ? "Starting review…" : "Review changes"} title="Review this folder’s changes" busy={busy} onClick={() => void go()} />;
}

/** The Review tab shows beside a thread linked to a review: its main thread, a fixer it sent to, or a thread in its folder. */
export function useReviewTabVisible({ threadId, environment }: ExperimentalThreadTabProps): boolean {
  const links = useThreadLinks();
  // For Switch between review and main thread, which is told only the thread.
  useEffect(() => noteThreadEnvironment(threadId, environment?.id ?? null), [threadId, environment?.id]);
  return !!links && !!threadReview(links, threadId, environment?.id ?? null);
}

function Notice({ children }: { children: string }) {
  return <p role="status" className="m-3 rounded-lg border border-border bg-muted/25 p-3 text-sm text-muted-foreground">{children}</p>;
}

/** The Review tab: which review, from what links it to this thread. */
export function ReviewTab({ threadId, environment }: ExperimentalThreadTabProps) {
  const links = useThreadLinks();
  const link = links && threadReview(links, threadId, environment?.id ?? null);
  if (!links) return <Notice>Loading the review…</Notice>;
  if (!link) return <Notice>This thread’s review is gone. Use Review changes below to start a new one.</Notice>;
  return <SettingsProvider><ReviewPane key={link.targetKey} targetKey={link.targetKey} main={link.main === threadId} /></SettingsProvider>;
}

const PART = "text-[11px] font-semibold uppercase tracking-wider text-subtle-foreground";

/**
 * The review in a thread's tab: its id and name with Review ↗, and Detach on the thread that's its main thread; its comments, each with where it stands (Open, Sent
 * to the main thread, Done, Resolved…), which open the review; and the review agent's chat, BB's own.
 */
function ReviewPane({ targetKey, main = false }: { targetKey: string; main?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const read = useThreadReview(targetKey);
  const { status } = useReviewLinks(read?.review ?? null);
  const [draft, setDraft] = useState<{ draft: Draft; stale: CommentLocation[]; discussions?: Discussion[] } | null>(null);
  const loadDraft = useCallback(() => { rpc.call("getDraft", { targetKey }).then((next) => setDraft(next as typeof draft), () => {}); }, [rpc, targetKey]);
  useEffect(loadDraft, [loadDraft]);
  useRealtime(`draft:${targetKey}`, loadDraft);
  // The review agent's thread, null before it's started, "failed" when it couldn't be read; undefined until read.
  const [agent, setAgent] = useState<string | null | "failed" | undefined>(undefined);
  const loadAgent = useCallback(() => { rpc.call("getConversation", { targetKey }).then(({ threadId }) => setAgent(threadId), () => setAgent((was) => was ?? "failed")); }, [rpc, targetKey]);
  useEffect(loadAgent, [loadAgent]);
  // Its chat deleted while it shows: the first message's box says so.
  const [deleted, setDeleted] = useState(false);
  const shown = useRef(agent);
  shown.current = agent;
  useRealtime(`conversation:${targetKey}`, (payload) => {
    if (typeof shown.current === "string" && (payload as { deleted?: string } | null)?.deleted === shown.current) setDeleted(true);
    loadAgent();
  });
  const items = useMemo(() => buildItems({ draft, threads: [], feedback: null, sections: [], patch: "", status }).filter((item) => item.kind === "draft"), [draft, status]);
  const open = () => navigate.toPluginPanel("review", { subPath: targetKey });
  // A comment's row opens the review at that comment.
  const show = (item: CommentItem) => { if (item.kind === "draft") askToShowComment(targetKey, item.comment); open(); };
  // Two panes can show the same review.
  const commentsId = useId();
  const [detaching, setDetaching] = useState(false);
  return (
    <section aria-label="Review" className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-start gap-2 border-b border-border py-2 pl-3 pr-1.5">
        <h2 className="flex min-w-0 flex-1 items-start gap-1.5 pt-1 text-sm font-medium">{read ? <ReviewTitle review={read.review} /> : "Review"}</h2>
        {main && <Button variant="ghost" size="sm" aria-label="Detach from review" className={cn("h-7 shrink-0 px-2 text-xs text-muted-foreground", TOUCH_CONTROL)} onClick={() => setDetaching(true)}>Detach</Button>}
        <Button variant="ghost" size="sm" aria-label="Go to review" className={cn("h-7 shrink-0 gap-1 px-2 text-xs text-muted-foreground", TOUCH_CONTROL)} onClick={open}>Review<Icon name="ArrowUpRight" className="size-3.5" aria-hidden /></Button>
      </div>
      <DetachConfirm targetKey={targetKey} open={detaching} title="this thread" onOpenChange={setDetaching} onDetached={() => {}} />
      <section aria-labelledby={commentsId} className="max-h-[45%] shrink-0 space-y-2 overflow-y-auto border-b border-border px-3 py-2.5">
        <h3 id={commentsId} className={PART}>Comments{!!read?.open && <span className="font-normal normal-case tracking-normal"> · {read.open} open</span>}</h3>
        {!draft ? <p role="status" className="text-sm text-muted-foreground">Loading the comments…</p>
          : items.length ? <ul className="space-y-1.5">{items.map((item) => <CommentRow key={item.id} targetKey={targetKey} item={item} expanded={false} current={false} onShow={show} showTitle="Show it in the review" />)}</ul>
          : <p className="text-sm text-muted-foreground">No comments yet. Open the review to read the code and comment.</p>}
      </section>
      <section aria-label="Review agent" className="flex min-h-0 flex-1 flex-col">
        <h3 className={cn(PART, "flex shrink-0 items-center gap-1.5 px-3 pb-1 pt-2.5")}><Icon name="Sparkles" className="size-3.5 text-(--ansi-13)" aria-hidden />Review agent</h3>
        {agent === undefined ? <p role="status" className="px-3 py-2 text-sm text-muted-foreground">Loading the review agent…</p>
          : agent === "failed" ? <div role="alert" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-sm text-muted-foreground">Couldn’t load the review agent’s chat.<Button variant="ghost" size="sm" className={cn("h-7 px-2 text-xs", TOUCH_CONTROL)} onClick={() => { setAgent(undefined); loadAgent(); }}>Try again</Button></div>
          // Its first message starts it here, choosing the agent, as in the review: you stay on the thread.
          : agent === null ? <AgentDock targetKey={targetKey} patch="" bare wasDeleted={deleted} />
          : <ThreadChat key={agent} threadId={agent} variant="compact" layout="contained" className="min-h-0 flex-1" />}
      </section>
    </section>
  );
}

/** A review as a thread names it: its id, as its pages lead with it, else its key. */
const reviewId = (link: { targetKey: string; id?: string }) => link.id ?? link.targetKey;

/**
 * In a thread's Info tab: "Main thread  api#4512 ↗", the label BB's, one id per review it's the main thread of, each going to that
 * review. A thread that was a review's main thread before says nothing.
 */
export function MainThreadOfRow({ threadId }: ExperimentalThreadInfoProps) {
  const links = useThreadLinks();
  const navigate = useBbNavigate();
  const of = links ? mainThreadOf(links, threadId) : [];
  if (!of.length) return null;
  // BB's label column is narrow: "Main thread of" was cut to "Main thread…". The value says which review.
  return <DetailRow label="Main thread" icon="Code" align="start">
    <span className="flex min-w-0 flex-wrap gap-x-2 gap-y-0.5">
      {of.map((link) => <button key={link.targetKey} type="button" title="Go to this review" onClick={() => navigate.toPluginPanel("review", { subPath: link.targetKey })}
        className={cn("inline-flex min-w-0 items-center gap-0.5 rounded-sm font-mono text-xs text-foreground underline decoration-border underline-offset-4 hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50", TOUCH_TARGET)}>
        <span className="truncate">{reviewId(link)}</span><Icon name="ArrowUpRight" className="size-3 shrink-0" aria-hidden />
      </button>)}
    </span>
  </DetailRow>;
}

/** The sidebar's row metadata reads the plugin's index of reviews once, for every row. */
export const useMainThreadMarks = () => useThreadLinks();

/** On a thread's row in BB's thread list: a small "Main thread" mark, its tooltip naming the reviews. Clicks open the thread. */
export function MainThreadMark({ thread, data }: ExperimentalThreadRowMetadataProps<ThreadLinks | null>) {
  const of = data ? mainThreadOf(data, thread.id) : [];
  if (!of.length) return null;
  const names = of.map(reviewId).join(", ");
  return <span title={`Main thread of ${names}`} aria-label={`Main thread of ${names}`} className="inline-flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
    <Icon name="Code" className="size-3 shrink-0" aria-hidden /><span className="truncate">Main thread{of.length > 1 ? ` · ${of.length}` : ""}</span>
  </span>;
}
