import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Markdown, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../src/rpc-contract";
import { githubThreadAt, linesOf, sameLocation, type CommentLocation } from "../../src/draft";
import { githubContext, latestMessageAt, topLevelLabel, type AskItem, type CommentItem, type DraftItem, type PrivateItem, type ThreadItem, type ThreadMessage } from "../../lib/comments";
import { answerReply, useReplyAsked } from "../../lib/comment-stops";
import { setCommentOpen } from "../../lib/comments-fold";
import { linkImages } from "../../lib/link-images";
import { useKnob } from "../../lib/settings";
import { cn } from "../../lib/utils";
import { useWorkspaceFor } from "../../lib/workspace-store";
import { useDraft } from "../DraftProvider";
import { InlineComposerContext, InlineDraftContext, AgentEvidence, AgentReply, CommentBody, ComposerFields, DiscussionView, NewFromAgentBadge, NotOnGithubBadge, SeverityBadge, type InlineComposer } from "../InlineDraft";
import { useSeenInView } from "../../lib/use-seen-in-view";
import { age } from "../time-ago";
import { TOUCH_CONTROL } from "../touch";
import { Avatar } from "../ui/avatar";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { InlineCode } from "../ui/inline-code";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { CheckBadge, FixStatus, frameOf, plainLine, TAG_TONE, ThreadState } from "./look";
import { MoveToSummary } from "./MoveToSummary";
import { ReplyBox } from "./ReplyBox";
import { CommentEditorMenu } from "../OpenInEditor";
import { useComments } from "./store";
import { ChooseToSend, SendNow, useSendable } from "../SendNow";
import { useStatusFacts } from "../../lib/review-links";
import { postable } from "../../src/draft";
import { FixButtons, FixReport, FixUndo, marksPreExisting } from "./FixTracking";
import { DoneForMe, DoneLine } from "./DoneForMe";

/**
 * In the code: inside pierre's code view, so it sets its own text style rather than inheriting the code's, at a
 * measure of 72 characters, hanging from its line.
 */
const CARD_CONTENT = "min-w-0 [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:whitespace-pre [&_pre_code]:whitespace-pre";
const INLINE_CARD = "mx-2 my-2 max-w-[min(72ch,calc(100%-1rem))] overflow-hidden rounded-lg bg-card [contain:inline-size] font-sans text-sm leading-[1.55] whitespace-normal text-foreground shadow-md";
/** A card's head, and the small actions in it. */
export const HEAD = "flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs text-muted-foreground";
const ACTION = cn("h-7 px-2 text-xs text-muted-foreground aria-disabled:pointer-events-none aria-disabled:opacity-50", TOUCH_CONTROL);
/** A card's action while the draft saves: aria-disabled, so a button pressed from the keyboard keeps the focus; `idle` disables it otherwise. */
const whileBusy = (busy: boolean, idle = false) => ({ disabled: idle && !busy, "aria-disabled": busy || undefined });

/** "src/a.ts:2", "src/a.ts:2 (old line)", the file alone, or the PR: a card's name says where it is. */
export function whereOf(item: CommentItem): string {
  if (!item.at) return "the PR";
  return `${item.at.file}${item.at.lines ? `:${item.at.lines}` : ""}${item.at.line !== null && item.at.side === "LEFT" ? " (old line)" : ""}`;
}

/**
 * One comment-like thing as a full card, the same in the code (`inline`) and in a list's expanded row (`row`): a GitHub
 * thread or an ask from your summary in both, and in a row also a draft comment or a private discussion, which the
 * code shows through InlineLocation.
 */
export function CommentCard({ targetKey, item, variant }: { targetKey: string; item: CommentItem; variant: "inline" | "row" }) {
  if (item.doneForMe && (item.kind === "thread" || item.kind === "private")) return <DoneLine targetKey={targetKey} id={item.id} latest={latestMessageAt(item)}
    github={item.kind === "thread" ? item.state === "resolved" ? "Resolved" : "Open" : undefined} who={item.who} body={item.kind === "thread" ? item.messages[0]?.body ?? "" : item.discussion.entries[0]?.body ?? ""} className={variant === "inline" ? "mx-2 my-2" : undefined} />;
  if (item.kind === "thread") return <ThreadCard targetKey={targetKey} item={item} variant={variant} />;
  if (item.kind === "ask") return <AskCard targetKey={targetKey} item={item} variant={variant} />;
  if (item.kind === "draft") return <DraftCard targetKey={targetKey} item={item} />;
  return <PrivateCard item={item} />;
}

const CLAMP = 280;

/** A long comment shows its start until you ask for the rest; `link` as CommentBody's. */
export function Clamped({ body, link = false }: { body: string; link?: boolean }) {
  const [all, setAll] = useState(false);
  const long = body.length > CLAMP || body.split("\n").length > 6;
  return <div>
    <div className={cn(!all && long && "max-h-[6.5rem] overflow-hidden [mask-image:linear-gradient(to_bottom,black_4.5rem,transparent)]")}><CommentBody body={body} link={link} /></div>
    {long && <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className={cn("mt-0.5 inline-flex items-center gap-0.5 rounded-sm text-xs text-muted-foreground hover:text-foreground", TOUCH_CONTROL)}>
      {all ? "Show less" : "Show all"}<Icon name={all ? "ChevronUp" : "ChevronDown"} className="size-3" aria-hidden />
    </button>}
  </div>;
}

/** Who wrote a message, and when. */
function Speaker({ message, children }: { message: ThreadMessage; children?: ReactNode }) {
  return <span className="flex min-w-0 items-center gap-1.5 text-xs">
    {message.author ? <Avatar login={message.author} size={16} /> : <Icon name="UserRound" className="size-4 text-subtle-foreground" aria-hidden />}
    <span className="truncate font-medium text-foreground">{message.who}</span>
    {message.bot && <Badge size="sm">bot</Badge>}
    {age(message.createdAt) && <span className="shrink-0 text-subtle-foreground">{age(message.createdAt)}</span>}
    {children}
  </span>;
}

/** The agent's check: what changed or what's missing, and where the fix is. */
function Evidence({ item, onFix }: { item: ThreadItem | AskItem; onFix?: () => void }) {
  if (!item.check?.evidence) return null;
  return <div className="flex gap-2 rounded-md border-l-2 border-(--ansi-13)/60 bg-(--ansi-13)/5 px-2.5 py-1.5">
    <Icon name="Sparkles" className="mt-0.5 size-3.5 shrink-0 text-(--ansi-13)" aria-label="Agent" />
    <Markdown content={linkImages(item.check.evidence)} className="min-w-0 flex-1 text-sm leading-relaxed" />
    {item.check.fix && onFix && <Button variant="link" size="sm" className={cn("h-auto shrink-0 self-start p-0 text-xs", TOUCH_CONTROL)} onClick={onFix}>Show the fix<Icon name="ArrowRight" className="size-3" aria-hidden /></Button>}
  </div>;
}

/**
 * A deferral the agent's check proposed: it holds back approving until you confirm it, with Confirm deferral; once
 * confirmed, it says so, with Reopen. Either click is yours alone.
 */
function Deferral({ targetKey, item }: { targetKey: string; item: ThreadItem | AskItem }) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  if (item.check?.verdict !== "deferred") return null;
  const confirmed = !!item.check.confirmed;
  const change = async (on: boolean) => {
    setBusy(true);
    try {
      const result = await rpc.call("confirmDeferral", { targetKey, itemId: item.id, confirmed: on });
      if (!result.ok) toast.error(result.error ?? "Couldn’t change the deferral.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn’t change the deferral.");
    } finally { setBusy(false); }
  };
  return <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
    <span className="min-w-0 flex-1">{confirmed ? "You confirmed the deferral." : "The agent proposes deferring this. It holds back approving until you confirm it."}</span>
    <Button variant={confirmed ? "ghost" : "outline"} size="sm" className={cn("h-7 shrink-0 px-2 text-xs", TOUCH_CONTROL)} disabled={busy} onClick={() => void change(!confirmed)}>
      <Icon name={confirmed ? "RotateCcw" : "CircleCheck"} className="size-3.5" aria-hidden />{confirmed ? "Reopen" : "Confirm deferral"}
    </Button>
  </div>;
}

/** Earlier replies stay folded, past the latest two. */
function Replies({ replies }: { replies: ThreadMessage[] }) {
  const [all, setAll] = useState(false);
  const hidden = replies.length - 2;
  if (!replies.length) return null;
  return <div className="space-y-2.5">
    {hidden > 0 && <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className={cn("inline-flex items-center text-xs text-muted-foreground hover:text-foreground", TOUCH_CONTROL)}>
      {all ? "Show fewer replies" : `Show ${hidden} earlier repl${hidden === 1 ? "y" : "ies"}`}
    </button>}
    <ul className="space-y-2.5">
      {(all ? replies : replies.slice(-2)).map((reply, index) => <li key={`${reply.createdAt}:${index}`} className="space-y-1">
        <Speaker message={reply} />
        <div className="min-w-0 pl-[22px]"><CommentBody body={reply.body} link /></div>
      </li>)}
    </ul>
  </div>;
}

/** "@dana’s comment", "@dana’s review", "your comment": whose words a GitHub item's Send carries. */
export function githubWhat(item: ThreadItem): string {
  const who = item.waitingOn ?? item.who;
  return `${who === "You" ? "your" : `${who}’s`} ${item.topLevel?.kind === "review" ? "review" : "comment"}`;
}

/**
 * On your own PR, whether a thread, review summary or comment on GitHub can go with Send: Send to thread on, and not
 * resolved. With no main thread, its Send offers a fresh thread or a fork.
 */
function useGithubSendable(targetKey: string, item: ThreadItem): boolean {
  const review = useWorkspaceFor(targetKey)?.review;
  const sendOn = useKnob("sendToThread");
  return sendOn && review?.kind === "pr" && review.ownPr === true && review.prState !== "MERGED" && review.prState !== "CLOSED" && item.state !== "resolved";
}

/** Where a GitHub item's last Send took it, or what the thread that took it reported, on its card. */
function SendStatus({ status }: { status: NonNullable<ThreadItem["sendStatus"]> }) {
  return <p className="text-xs text-muted-foreground"><FixStatus status={status} /></p>;
}

/**
 * A thread on GitHub: who started it and when, its state and the agent's check, the messages, and its reply. In the
 * code a resolved one starts as a pill (LineThreads), and Hide folds it back to one. On your own PR, also a review
 * summary or comment on the PR (`topLevel`), which has no reply box or Resolve of its own; and each has Send, which
 * takes its author's words to the main thread, or a fresh one.
 */
function ThreadCard({ targetKey, item, variant }: { targetKey: string; item: ThreadItem; variant: "inline" | "row" }) {
  const actions = useComments(targetKey, "actions");
  const sendable = useGithubSendable(targetKey, item);
  // What Send warned, or why it failed, under the card.
  const [sendNote, setSendNote] = useState<ReactNode>(null);
  const busy = useComments(targetKey, "busy").includes(item.id);
  const api = useWorkspaceFor(targetKey);
  const navigate = useBbNavigate();
  const inline = variant === "inline";
  // In a list, the row above it names who and what state, and folds it.
  const [shut, setShut] = useState(false);
  const pill = inline && item.state === "resolved";
  const open = !inline || !shut;
  const [writing, setWriting] = useState(false);
  const [menu, setMenu] = useState(false);
  const replyButton = useRef<HTMLButtonElement>(null);
  const where = whereOf(item);
  const [first, ...replies] = item.messages;
  const followUp = item.at && api ? () => api.followUp(item.at!.file, item.at!.line, item.at!.side, item.url) : null;
  const replyShows = writing || !!item.replyDraft;
  // r, on the thread stepping landed on: the card in the code opens its reply box, once, if it mounts only after r.
  const asked = useReplyAsked(targetKey);
  useEffect(() => {
    if (!inline || asked?.id !== item.id) return;
    answerReply(targetKey);
    setShut(false);
    setWriting(true);
  }, [inline, asked, item.id, targetKey]);
  // Hidden, one line says what's under it.
  const shutLine = [item.state === "resolved" && item.resolvedBy ? `Resolved on GitHub · by @${item.resolvedBy}` : null, replies.length ? `${replies.length} repl${replies.length === 1 ? "y" : "ies"}` : null].filter(Boolean).join(" · ");
  return (
    <article tabIndex={-1} aria-label={item.topLevel ? `GitHub ${item.topLevel.kind === "review" ? "review summary" : "comment"} on the PR` : `GitHub thread on ${where}`} className={cn(inline ? INLINE_CARD : "min-w-0 rounded-lg bg-card pt-2.5 text-sm", "outline-none focus-visible:ring-2 focus-visible:ring-ring/50", frameOf(item), CARD_CONTENT)}>
      <section aria-label="On GitHub · public">
      <div className={cn(HEAD, !open && "pb-1")}>
        <span className="flex shrink-0 items-center gap-1.5"><Icon name="Github" className="size-3.5 shrink-0" aria-hidden />On GitHub · public</span>
        {!first && <span className="font-medium text-foreground">{item.who}</span>}
        {item.tag && <Badge tone={TAG_TONE[item.tag] ?? "neutral"} size="sm">{item.tag}</Badge>}
        <ThreadState item={item} />
        {item.check && <CheckBadge check={item.check} />}
        {inline && <Button variant="ghost" size="sm" aria-expanded={open} className={cn(ACTION, "ml-auto")} onClick={() => (pill && open ? setCommentOpen(targetKey, item.id, false) : setShut(open))}>{open ? "Hide" : "Show"}</Button>}
      </div>
      {open ? <div className="min-w-0 space-y-2.5 px-3 pb-2.5">
        {first && <Speaker message={first}>{item.topLevel && <Badge size="sm">{topLevelLabel(item.topLevel)}</Badge>}</Speaker>}
        {first && <Clamped body={first.body} link />}
        <Replies replies={replies} />
        <Evidence item={item} onFix={item.check?.fix && api ? () => api.showLocation(item.check!.fix!.file, item.check!.fix!.line, "RIGHT") : undefined} />
        <Deferral targetKey={targetKey} item={item} />
        {actions && replyShows && <ReplyBox targetKey={targetKey} item={item} where={where} actions={actions} busy={busy} writing={writing} onClose={() => setWriting(false)} replyButton={replyButton} />}
        {actions && <div className="-mb-1 -ml-2 flex flex-wrap items-center gap-0.5">
          {!replyShows && !item.topLevel && <Button ref={replyButton} variant="ghost" size="sm" className={ACTION} disabled={busy || item.replyTo === null} onClick={() => setWriting(true)}><Icon name="Github" className="size-3.5" aria-hidden />Reply on GitHub</Button>}
          {/* Unlike the draft, it doesn't wait for Submit: its name says where it goes, with no tooltip to find. Resolved
              here, the card stays open where it is, with the focus, rather than fold to a pill. */}
          {!item.topLevel && <Button variant="ghost" size="sm" className={ACTION} disabled={busy} onClick={() => { if (inline) setCommentOpen(targetKey, item.id, true); void actions.setResolved(item.id, item.state !== "resolved"); }}>
            <Icon name="Github" className="size-3.5" aria-hidden />{item.state === "resolved" ? "Unresolve on GitHub" : "Resolve on GitHub"}
          </Button>}
          {(followUp || item.url) && <Popover open={menu} onOpenChange={setMenu}>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="sm" aria-label={`More on the thread on ${where}`} className={cn(ACTION, "w-7 px-0")}><Icon name="MoreHorizontal" className="size-3.5" aria-hidden /></Button>
            </PopoverTrigger>
            <PopoverContent align="start" mobileTitle="Thread" className="w-52 p-1">
              {followUp && <Button variant="ghost" size="sm" className={cn("w-full justify-start text-muted-foreground hover:text-foreground", TOUCH_CONTROL)} onClick={() => { setMenu(false); followUp(); }}>
                <Icon name="MessageSquarePlus" aria-hidden />Follow up
              </Button>}
              {item.url && <Button variant="ghost" size="sm" className={cn("w-full justify-start text-muted-foreground hover:text-foreground", TOUCH_CONTROL)} onClick={() => { setMenu(false); navigate.openUrl(item.url!); }}>
                <Icon name="Github" aria-hidden />Open on GitHub
              </Button>}
            </PopoverContent>
          </Popover>}
        </div>}
      </div> : <p className="truncate px-3 pb-2 text-xs text-muted-foreground">
        {shutLine}{shutLine && first && " · "}
        {/* Its code without the chip's ground, which the cut would leave as a sliver before the ellipsis. */}
        {first && <>{first.who}: <span className="text-foreground/90 [&_code]:bg-transparent [&_code]:px-0"><InlineCode text={plainLine(first.body)} /></span></>}
      </p>}
      </section>
      {open && <ThreadPrivate targetKey={targetKey} item={item} variant={variant} note={item.sendStatus || sendNote ? <>{item.sendStatus && <SendStatus status={item.sendStatus} />}{sendNote}</> : null}>
        {sendable && <SendNow targetKey={targetKey} comment={{ threadId: item.id }} to={api?.mainThread ?? null} what={githubWhat(item)} className={ACTION} onNote={setSendNote} />}
      </ThreadPrivate>}
    </article>
  );
}

function ThreadPrivate({ targetKey, item, variant, children, note }: { targetKey: string; item: ThreadItem; variant: "inline" | "row"; children: ReactNode; note: ReactNode }) {
  const draft = useContext(InlineDraftContext);
  const composer = useContext(InlineComposerContext);
  if (variant === "row") return <PanelThreadPrivate targetKey={targetKey} item={item} note={note}>{children}</PanelThreadPrivate>;
  const at = githubThreadAt(item.id);
  return <PrivateZone targetKey={targetKey} item={item} note={note} composer={draft?.composer?.asking && sameLocation(draft.composer, at) ? composer : null}
    busy={draft?.busy ?? false} writing={draft?.writing ?? false} canAsk={!!draft?.canAskThread}
    onAsk={() => draft?.ask(at, githubContext(item))}>{children}</PrivateZone>;
}

function PanelThreadPrivate({ targetKey, item, children, note }: { targetKey: string; item: ThreadItem; children: ReactNode; note: ReactNode }) {
  const draft = useDraft();
  const composer = usePanelComposer();
  const at = githubThreadAt(item.id);
  return <PrivateZone targetKey={targetKey} item={item} note={note} composer={boxAt(draft, at) === "ask" ? composer : null}
    busy={draft.busy} writing={draft.writing} canAsk={draft.canAskThread} sticky
    onAsk={() => draft.openComposer({ ...at, thread: githubContext(item) }, false, true)}>{children}</PrivateZone>;
}

function PrivateZone({ targetKey, item, composer, busy, writing, canAsk, onAsk, sticky = false, children, note }: {
  targetKey: string; item: ThreadItem; composer: InlineComposer | null; busy: boolean; writing: boolean; canAsk: boolean; onAsk(): void; sticky?: boolean; children: ReactNode; note: ReactNode;
}) {
  return <section aria-label="Private · only you and the agent" className="mx-2 mb-2 min-w-0 rounded-lg border border-border bg-muted/30">
    {item.discussion && <p className={cn("flex items-center gap-1.5 rounded-t-lg bg-card px-2.5 py-2 text-xs font-medium text-muted-foreground", sticky && "sticky top-0 z-10")}><Icon name="Lock" className="size-3.5 shrink-0" aria-hidden />Private · only you and the agent</p>}
    {item.discussion && <DiscussionView discussion={item.discussion} titled={false} chat={null} busy={busy} />}
    {note && <div className="space-y-2 px-2.5">{note}</div>}
    {composer && <ComposerFields mode="ask" busy={busy} composer={composer} />}
    <div className="flex flex-wrap items-center gap-0.5 px-1 pb-1">
      {!composer && <AgentReply at={githubThreadAt(item.id)} disabled={!canAsk || busy || writing} onClick={onAsk} />}
      {children}
      <DoneForMe targetKey={targetKey} id={item.id} latest={latestMessageAt(item)} />
    </div>
  </section>;
}

/** An ask from your earlier review summary, and the agent's check of it. */
function AskCard({ targetKey, item, variant }: { targetKey: string; item: AskItem; variant: "inline" | "row" }) {
  const api = useWorkspaceFor(targetKey);
  return (
    <article aria-label={item.title} className={cn(variant === "inline" ? INLINE_CARD : "overflow-hidden rounded-lg bg-card pt-2.5 text-sm", frameOf(item), CARD_CONTENT)}>
      {variant === "inline" && <div className={HEAD}>
        <Icon name="FileText" className="size-3.5 shrink-0" aria-hidden />
        <span className="font-medium text-foreground">{item.label}</span>
        {item.check && <CheckBadge check={item.check} />}
      </div>}
      <div className="space-y-2.5 px-3 pb-2.5">
        <p className="text-sm">{item.title}</p>
        <Evidence item={item} onFix={item.check?.fix && api ? () => api.showLocation(item.check!.fix!.file, item.check!.fix!.line, "RIGHT") : undefined} />
        <Deferral targetKey={targetKey} item={item} />
      </div>
    </article>
  );
}

/** The comment box of the side panel's draft, as a card's box: an edit of the comment, or a message to the agent. */
export function usePanelComposer(): InlineComposer {
  const draft = useDraft();
  return {
    body: draft.body, edited: draft.edited, replacing: draft.replacing, changedWhileEditing: draft.changedWhileEditing, askSees: draft.askSees, change: draft.changeBody, textareaRef: draft.bodyRef, error: draft.composerError, rebuilding: draft.rebuilding,
    keepOnCurrentDiff: draft.olderDiff ? draft.keepOnCurrentDiff : null, severity: draft.severity, changeSeverity: draft.setSeverity,
    save: () => { void draft.addComment(); }, askAgent: () => { void draft.askAgent(); }, cancel: draft.cancelComposer,
    suggest: draft.suggestable ? draft.suggestChange : null,
  };
}

/** Whether the side panel's box is open at a place, rather than in the code or on the summary. */
function boxAt(draft: ReturnType<typeof useDraft>, at: CommentLocation): "edit" | "ask" | null {
  if (!draft.showComposer || draft.inline || draft.onSummary || !sameLocation({ file: draft.file, line: Number(draft.line), side: draft.side }, at)) return null;
  return draft.asking ? "ask" : draft.editing ? "edit" : null;
}

/** For a box in the panel whose line the code doesn't draw, narrowed to what changed since: shows all of it, and the box under its line. */
export function ShowBoxInDiff({ className }: { className?: string }) {
  const draft = useDraft();
  if (!draft.showBoxInDiff) return null;
  return <Button variant="ghost" size="sm" className={cn("h-7 px-2 text-xs", TOUCH_CONTROL, className)} onClick={draft.showBoxInDiff}>Show in diff</Button>;
}

/** A draft comment in a list, under its row: its words, its discussion with the agent, its box, and what you can do. */
function DraftCard({ targetKey, item }: { targetKey: string; item: DraftItem }) {
  const draft = useDraft();
  const composer = usePanelComposer();
  const { comment } = item;
  const box = boxAt(draft, comment);
  const where = `${comment.file}:${linesOf(comment)}`;
  const preExisting = useKnob("preExistingFindings");
  const facts = useStatusFacts();
  const sendable = useSendable(draft.editable ? targetKey : undefined, comment);
  // What Send now warned, or why it failed, under the comment.
  const [sendNote, setSendNote] = useState<ReactNode>(null);
  // The agent's, new to you until its card has been in view.
  const cardRef = useRef<HTMLElement>(null);
  useSeenInView(cardRef, !!item.unseen, () => draft.markSeen(comment));
  return (
    <article ref={cardRef} data-comment-at={`${comment.file}:${comment.line}:${comment.side}`} tabIndex={-1} aria-label={`Draft comment on ${where}`} className={cn("overflow-hidden rounded-lg bg-card text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50", frameOf(item), CARD_CONTENT)}>
      {box === "edit" ? <>
        {draft.showBoxInDiff && <p className="flex justify-end px-1.5 pt-1.5"><ShowBoxInDiff /></p>}
        {comment.startLine !== undefined && <p className="px-2.5 pt-2.5 text-xs text-muted-foreground tabular-nums">Lines {linesOf(comment)}</p>}
        <ComposerFields mode="edit" busy={draft.busy} composer={composer} controlsRef={draft.composerControls} />
      </> : <div className="space-y-2 px-3 pb-2.5 pt-2.5">
        {/* The row above says its status; right after Resolve or Dismiss, Undo is here. */}
        <FixUndo targetKey={targetKey} comment={comment} onFix={draft.setFix} label />
        {item.unseen && <p className="flex"><NewFromAgentBadge /></p>}
        {(comment.startLine !== undefined || comment.side !== "RIGHT") && <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {comment.startLine !== undefined && <span className="tabular-nums">Lines {linesOf(comment)}</span>}
          {comment.side === "LEFT" && <Badge size="sm">Old line</Badge>}
          {comment.side === "LOCAL" && <NotOnGithubBadge />}
        </p>}
        <CommentBody body={comment.body} link={comment.author === "agent"} />
        {comment.evidence && <AgentEvidence evidence={comment.evidence} />}
        <FixReport comment={comment} checks={draft.checks} />
        {item.state === "older-diff" && item.posts && <p className="text-xs text-warning-text">Drafted against an older diff. Edit and save it, or remove it, before you submit.</p>}
        {sendNote}
        {draft.editable && <div className="-mb-1 -ml-2 flex flex-wrap gap-0.5">
          <FixButtons targetKey={targetKey} comment={comment} checks={draft.checks} busy={draft.busy} posts={facts.posts && postable(comment, facts.own)} className={ACTION} onFix={draft.setFix} />
          <Button variant="ghost" size="sm" aria-label={`Edit comment on ${where}`} className={ACTION} {...whileBusy(draft.busy, draft.writing)} onClick={() => { if (!draft.busy && !draft.writing) draft.openComposer(comment, false); }}><Icon name="Edit" className="size-3.5" aria-hidden />Edit</Button>
          {/* Once it has a discussion, Reply at its foot goes on with it. */}
          {!item.discussion && !box && <Button variant="ghost" size="sm" aria-label={`Ask agent about the comment on ${where}`} className={cn(ACTION, "text-(--ansi-13) hover:text-(--ansi-13)")} {...whileBusy(draft.busy, draft.writing)} onClick={() => { if (!draft.busy && !draft.writing) draft.openComposer(comment, false, true); }}><Icon name="Sparkles" className="size-3.5" aria-hidden />Ask agent</Button>}
          {sendable === "choose" ? <ChooseToSend targetKey={targetKey} className={ACTION} /> : sendable && <SendNow targetKey={targetKey} comment={comment} to={sendable} className={ACTION} onNote={setSendNote} />}
          {preExisting && item.state !== "older-diff" && marksPreExisting(comment) && <Button variant="ghost" size="sm" className={ACTION} {...whileBusy(draft.busy)} onClick={() => { if (!draft.busy) void draft.markPreExisting(comment, comment.introduced !== false); }}>
            <Icon name="History" className="size-3.5" aria-hidden />{comment.introduced === false ? "Mark as from this PR" : "Mark as pre-existing"}
          </Button>}
          <Button variant="ghost" size="sm" aria-label={`Remove comment on ${where}`} className={cn(ACTION, "hover:text-destructive-text")} {...whileBusy(draft.busy)} onClick={() => { if (!draft.busy) void draft.removeComment(comment); }}><Icon name="Trash2" className="size-3.5" aria-hidden />Remove</Button>
          {item.state === "older-diff" && item.posts && <MoveToSummary comments={[comment]} className={ACTION} />}
          <CommentEditorMenu comment={comment} />
        </div>}
      </div>}
      {item.discussion && <DiscussionView discussion={item.discussion} titled chat={draft.chat} busy={draft.busy} writing={draft.writing} onUndo={draft.editable && !box ? () => void draft.undo(item.discussion!) : undefined}
        onReply={draft.editable && !box ? () => draft.openComposer(comment, false, true) : undefined} />}
      {box === "ask" && <ComposerFields mode="ask" divided busy={draft.busy} composer={composer} />}
    </article>
  );
}

/** A private discussion with the agent about lines without a comment, under its row. */
function PrivateCard({ item }: { item: PrivateItem }) {
  const draft = useDraft();
  const composer = usePanelComposer();
  const { discussion } = item;
  const box = boxAt(draft, discussion);
  return (
    <article aria-label={`Private discussion on ${whereOf(item)}`} className={cn("overflow-hidden rounded-lg text-sm", frameOf(item), CARD_CONTENT)}>
      <DiscussionView discussion={discussion} titled={false} chat={draft.chat} busy={draft.busy} onUndo={draft.editable && !box ? () => void draft.undo(discussion) : undefined} />
      {box === "ask" ? <ComposerFields mode="ask" divided busy={draft.busy} composer={composer} /> : <div className="flex flex-wrap gap-0.5 px-1 pb-1.5">
        {draft.editable && <AgentReply at={discussion} disabled={draft.busy || draft.writing} onClick={() => draft.openComposer(discussion, false, true)} />}
        <DoneForMe targetKey={draft.targetKey} id={item.id} latest={latestMessageAt(item)} />
      </div>}
    </article>
  );
}
