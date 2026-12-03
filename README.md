<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/icon-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/icon-light.svg">
  <img src="docs/images/icon-light.svg" width="64" height="64" alt="Code Review Workspace icon">
</picture>

# Code Review Workspace

Understand a pull request well enough to approve it: agents turn the change into a guided walkthrough and draft the review, and you decide what reaches GitHub.

A [BB](https://getbb.app) plugin for reviewing a GitHub pull request or a local Git change. It's for reviewers who need to understand a change before they approve it, often one an agent wrote.

Formerly **Guided Review**. Coming from it? See [Moving from Guided Review](#moving-from-guided-review).

[Quick start](#quick-start) · [Requirements](#requirements) · [Full guide](docs/guide.md)

<img src="docs/screenshots/chapter-drafts-dark.webp" alt="A chapter of a pull request shows the diff of lib/turn.ts with two agent-drafted comments inline, one marked Blocking with a suggested change and one marked Should fix and Pre-existing.">

**Agent-drafted comments:** severity-tagged drafts with suggested changes, which you edit or remove.

## What you can do

### Know where to look before you read a line

An agent writes a guide to the change: what it does and why, then chapters in reading order, each with a risk level. The Overview starts you on the lines most likely to hide a defect.

- **Start here** lists the one to three riskiest lines, each a click from the code.
- **Requirements** checks what the PR's description and linked issues ask for against the diff: covered, partial, missing, or unclear, with evidence.
- Medium- and high-risk chapters say what to verify. **Dig deeper** asks the agent for a closer pass over one, then marks each item checked and lists the comments it added.
- Lockfiles, generated files, and diffs over 1,500 changed lines start folded. The reading-time estimate skips lockfiles and generated files.

<img src="docs/screenshots/overview-dark.webp" alt="A review Overview lists what the PR does and why, three Start here hotspots, requirements scored 2 of 4 covered, a failing CI check, and chapters with High risk badges.">

**Chaptered guide:** the Overview shows what changed, where to start, requirement coverage and checks.

### Start from a drafted review, not a blank page

When the guide is ready, the review agent reviews the change and drafts line comments, a summary, and a suggested verdict. You keep, edit, or remove each one. Nothing posts until you submit, or ask the review agent to post and click **Post**.

- Each comment has a severity: **Blocking**, **Should fix**, **Question**, or **Nit**.
- A draft can carry a suggested change. **How the agent checked** says what it read or ran, with file:line, and stays in BB.
- The automatic review asks for at most 10 comments, each confirmed in the code.
- **Review with focuses** (opt-in, beta): **Docs**, **Repo rules**, **Bugs**, **Error handling**, **Tests**, **Types**, and **Security** templates read independently; the review agent confirms their findings. Only Docs starts enabled; saved lists stay unchanged. Add focus offers all seven or a blank focus, with at most four enabled. Bugs intentionally adds a second bug pass.
- Problems the PR didn't introduce are marked **Pre-existing**, and don't count as blocking against Approve.
- Remove an agent's comment with a reason (**Wrong**, **Intended**, **Already known**, or **Not worth it**), and it won't raise it again unless the code changes.

<img src="docs/screenshots/comments-panel-dark.webp" alt="The Comments panel on Not submitted counts four agent drafts, 2 blocking, 2 should fix and 1 pre-existing, and expands one to show its suggested change and how the agent checked it.">

**Comments panel:** every draft in one place, by severity, with the agent's evidence.

### Get answers about any line without leaving the diff

**Ask agent** opens the review agent beside the code, in BB's own side panel and chat, as on a thread's page. It can read any file of the review: at the PR's head, at the diff's start, or at the commit you last reviewed.

- Ask about a line, a range, or selected text. The discussion stays under its line, private to you, and never posts.
- GitHub cards separate **On GitHub · public** from **Private · only you and the agent**. **Ask agent** answers privately under the thread, even on closed or merged PRs; **Reply on GitHub** and **Resolve on GitHub** stay public.
- **Done for me** hides a GitHub thread, PR item or private line discussion in BB, with **Undo** in a folded group at the bottom of Comments. Nothing resolves on GitHub or gets deleted; a newer message reopens it.
- On a failing GitHub Actions check, **Ask agent** quotes the end of its failed log into the agent's box.
- The agent reads the PR's description, linked issues, commits, failing CI, other reviewers' open threads, and the repo's instruction files.

<img src="docs/screenshots/ask-agent-dark.webp" alt="Lines 191–192 of a diff have a private thread below them, where the reviewer asks a question and the agent answers with file and line references and a test it ran.">

**Ask agent:** a private question about two lines, answered with file:line evidence.

### Post one review, checked before you approve

**Finish review** shows the summary, the verdict, and exactly what will be posted. **Submit to GitHub** posts it all as one review.

- The agent suggests a verdict. Only you pick it.
- While you approve, it flags blocking comments, unviewed files in high-risk chapters and flagged files, and, when the agent suggests Approve, files it didn't read, and lists chapters read faster than your pace for code, tests or docs, which a chapter also says as you mark it viewed, until you say it's fine.
- It posts as the GitHub account it verified. If GitHub's answer is lost, it looks for the review it just posted rather than post it twice.
- After you submit, it offers the next review that needs you.

<img src="docs/screenshots/finish-review-dark.webp" alt="The Finish review panel opens on the agent's summary, followed by the verdict set to Comment and a Submit to GitHub button. Beside it, the diff of lib/file-tree.ts shows an agent draft marked Should fix, with a suggested change.">

**Finish review:** you submit one review, with the summary and verdict in view.

### See whose turn it is

**All reviews** sorts every review into Needs review, Waiting on author, Reviewed, and Archive. A push alone never makes a review your turn: authors often push one fix at a time.

- A re-request, a question for you, a mention, or your feedback being handled brings a review back.
- PRs that request your review join the list from GitHub, and so do your own open PRs, with everyone's comments: a teammate's comment waiting for your reply brings yours back as **Your PR · 3 new comments**; a bot's never does.
- Rows show checks, size, and your feedback's progress, such as `2/5 addressed`. Stacked PRs sit together, bottom first.
- **Snooze**, **Pin**, and **Archive** set reviews aside, each with Undo. BB's thread list shows Needs review too.
- **Rename…** gives a review a name of your own in your lists; its Overview keeps the PR's title under it, and nothing changes on GitHub.
- With the separate Needs You plugin, you get an alert when a guide is ready or a review becomes your turn.
- Other BB plugins, such as a board of tickets, read who each review waits on and whether you've approved it with one call, [`reviews.v1.status`](docs/plugin-api.md).

<img src="docs/screenshots/all-reviews-dark.webp" alt="The All reviews list shows four PRs under Needs review, with status lines for Your PR, Checks failing, and Stack 1 of 2 and 2 of 2.">

**All reviews:** each row shows whose PR it is, its checks, its size, and its place in a stack.

### Re-review only what changed

After new commits, **Since your review** shows only what changed since the commit you reviewed. The review agent checks your earlier feedback against it before you start.

- Rebases and merges from the base branch don't show up as changes.
- The agent marks each of your earlier threads, and each ask in your review summary, **Addressed**, **Partial**, **Not addressed**, **Author disagrees**, **Unclear**, or **Deferred**, with one line of evidence. A deferral keeps blocking approval until you confirm it.
- It drafts replies to your threads. Each waits until you choose **Post to GitHub**.
- **Request what's left** drafts a Request changes listing what's still open, deferrals you confirmed aside.
- Compare with any earlier commit of the PR, not just your last review.

<img src="docs/screenshots/since-your-review-dark.webp" alt="A review Overview after a follow-up commit shows a Since your review summary, 5/9 addressed, checks passing, a Review changes button, and chapters marked 1 changed and 2 changed.">

**Since your review:** what changed since you reviewed, and where to look first.

<img src="docs/screenshots/rereview-check-dark.webp" alt="The Comments panel shows the agent's check of a new commit, scoring 5 of 9 points addressed. Earlier threads carry Addressed, Not addressed or Unclear badges, and three have an unsent reply draft.">

**Re-review check:** each earlier comment is scored against the new commits.

### Catch what a quick read misses

Some changes look harmless in a diff. The plugin marks them where you'll see them, before you read the code.

- A lockfile shows the packages it adds and removes, and warns when one downloads from a host other than its registry. The agents get the same summary.
- A test file whose diff removes assertions or skips tests says so: "3 assertions removed · 1 test skipped". The agents are asked to check it.
- Hidden bidirectional Unicode in a path or an added line gets a warning: it can make code read differently than it runs.
- CI failures with annotations show under the line that failed, with **Comment** and **Ask agent**.
- A Markdown file can show **Rendered**, as GitHub's rich diff does: added, changed, and removed blocks, list items and table rows marked, changed words struck and underlined, changed links said, and comments on its blocks, rows, code lines, or selected lines that post to the lines GitHub takes.

<img src="docs/screenshots/lockfile-flags-dark.webp" alt="A chapter shows an agent draft about a hidden right-to-left override character, and a collapsed package-lock.json flagged +1 package and Downloads from downloads.example.com.">

**Supply-chain flags:** new packages and non-registry download hosts are flagged on the lockfile.

<img src="docs/screenshots/tests-weakened-dark.webp" alt="A test file header is flagged 3 assertions removed and 1 test skipped, under a chapter intro that asks the reviewer to check the lost coverage.">

**Test-integrity flags:** removed assertions and skipped tests are called out.

<img src="docs/screenshots/ci-in-code-dark.webp" alt="A failing test's assertion error appears under line 47 of the test file, with Comment, Ask agent and View check actions.">

**CI failures in the code:** a failing check shows under the line that failed.

### The review agent does review work when you ask

Ask the review agent, in **Ask agent**, and it does the work: replies, PR comments, and your review, on any PR; merging any PR you can merge, after the Post form; and on your own PRs, also the title, description, labels, reviewers, assignees, and closing.

- Whatever posts under your name shows its exact text first, with a **Post** button. A typed "yes" works too, and "just post it" skips the preview.
- Only your own message or click in that review approves, merges, or closes. Asked from another of your threads, they wait in Needs review as **Ready to approve**, for one click.
- A risky ask, such as merging with checks still running, gets one pushback and a better route, then happens your way.
- Turns the plugin starts on its own, such as the automatic review, only draft: they never post or send.
- **Let the review agent act when you ask**, in Settings, turns it off: the agent only drafts, as before. All of this is instructions to an agent with a shell, not a sandbox: see [What the agents can and can't do](docs/guide.md#what-the-agents-can-and-cant-do).
- By default, agents start on their own only on your own PRs, local reviews, and PRs from the repository's owner, members, and collaborators, and not on a branch in someone else's fork. You can change who in Settings. PR text reaches them fenced as untrusted data, and the repo's instruction files are read from the PR's base, never its head.

### Hand fixes back to the agent that wrote the code

Review a thread's work while it's still in its folder, on any machine: **Review changes**, above the thread's message box in BB, or `bb review` from the thread or any of its subagents. There's one review per folder and branch (a detached HEAD or jj checkout too, by the branch at HEAD), uncommitted and new files included, and `bb review` prints what its diff is against; when the code changes, it says so, with **Update**. Threads linked to a review get a **Review** tab beside their chat, with its comments and its agent.

```sh
bb review                            # this thread's folder, on any machine: one review per folder and branch
bb review main                       # your working tree against main
bb review my-feature --base main     # what the branch changed since it left main
bb review https://github.com/acme/web/pull/42
```

- Your comments go to the review's main thread, the thread that writes the code: **Send** in Finish review takes the ones you pick, and **Send to fix** on a comment sends it alone. **Main thread ↗** goes to that thread, and back with its **Review · 2 open ↗**; **Show beside review** shows its chat in BB's side panel instead; with no main thread yet, that tab is where you pick one, by search, or start one with a brief and an agent. **Fix in a new thread** starts a new one, which becomes the main thread. Agents show, set, start or detach it with `bb review thread`; opening a PR's review from a thread doesn't link it. Nothing goes to GitHub.
- Each comment gets an id the thread reports on. It's told not to push until you say, unless you turn on **Let it push when done**.
- Once it has reported them all, or says it's finished, the review comes back **Ready to re-review**, with the review agent's check of each fix. Each card says where its fix stands: **Done for me** and **Won't fix** settle it in BB alone; **Reopen** sends it with the next Send.
- On your own change, Submit posts only open comments: ones sent to fix or marked **Done for me** or **Won't fix** stay in BB.
- If it goes idle first, as it does while subagents work, the review says "1 of 6 reported", with **Check now**.
- **Push** in Finish review has the main thread commit what you reviewed, checks that commit against what you reviewed, warning first when they differ, then has the thread push exactly that commit, never forced.
- **Push and open PR** in Finish review pushes, then has the review agent draft the PR. However the PR opens, the same review becomes the PR's within seconds, its id from before still naming it, and merges with the PR's own review if it has one.
- The folder stays attached: **Not pushed yet**, a page after the chapters, shows what isn't on GitHub yet, and a comment on a line there goes with Send, then moves to the PR once it's pushed.
- Reviewing the PR already, a teammate's too? **Review changes** in a thread on its branch joins that review rather than start another: its changes show in Not pushed yet, the thread gets your Sends, and Push asks before it puts a commit on someone else's branch.
- On your own PR, teammates' comments go through the same loop: **Send** them to the thread that wrote it, or to a fresh thread at the PR's head that the review briefs.
- Agents in your threads can add draft comments and a summary with `bb review comment` and `bb review summary`. They change only the local draft.
- **Open in editor** opens a local review's file at the line.

### Review from the keyboard, the palette, or your phone

- Single keys move through files, chapters, changes, and comments, and mark files viewed. `?` lists them.
- BB's command palette offers **Next review that needs me** (⌘⇧U on a Mac), **Review PR from clipboard**, and **Switch between review and main thread** (⌘⇧.).
- On a phone, a dock at the bottom holds the chapters, Comments, Ask agent, and Full screen. On touch screens, iPads included, every control is a 44px target.
- Every feature that can get in the way has a switch in Settings. You pick each agent's provider, model, effort, and machine.

<img src="docs/screenshots/shortcuts-dark.webp" alt="The Keyboard shortcuts dialog lists keys for moving between files, chapters and comments, marking viewed, panels, views and comments.">

**Keyboard-first:** move, mark and comment without leaving the keyboard.

<img src="docs/screenshots/phone-dark.webp" width="378" alt="On a phone, a review Overview shows the PR title, Your PR, 5/9 addressed and Checks passing, a Review changes button, Since your review, What and why, and Start here, above a bottom bar.">

**Phone layout:** the same review reads on a phone.

## Is this for you?

- **Yes,** if you want an agent's draft to start from, and the final say on every word that posts.
- **Not for** posting an agent's findings one by one. Rob Ennals' [Code Review](https://github.com/robennals/bb-plugins/tree/HEAD/plugins/code-review) plugin does that.

## Requirements

- **BB 0.48 or later** (plugin SDK 0.6.79+), running on **Node 24 or later**. No npm or build step is needed.
- **`git` and GitHub CLI (`gh`)** on the machine running BB (the BB server), signed in to github.com. No token is pasted into the plugin.
- **A BB agent provider**, connected in BB's Settings. Guides and reviews use its normal usage allowance.
- **At least one BB project.** A review you start from the panel runs in your Personal project, or in the first project if there's none.
- **Optional: Needs You** (plugin id `inbox`), 0.2.0-beta.3 or later, for alerts. It's a separate plugin, listed in the BB Community marketplace ([source](https://github.com/notpritam/bb-plugin-inbox)). See [Notifications](docs/guide.md#notifications).

Limits:

- GitHub features support github.com only.
- A review of a local ref, such as `bb review main`, needs its checkout on the BB server. A thread's folder, `bb review` with no ref, can be on any enrolled machine.
- Each reviewer uses their own BB installation and GitHub identity. On a shared BB server, credentials, settings, and saved reviews are shared.

## Quick start

1. Install Code Review Workspace from its Git repository:

   ```sh
   bb plugin install git:github.com/AndrewBird81/bb-plugin-code-review-workspace@^1.0.0
   ```

2. On the BB server, sign in to GitHub: `gh auth login --hostname github.com`.
3. Open **Code Review Workspace** in BB's sidebar. With no reviews yet, **All reviews** checks your setup.
4. Paste a GitHub PR link into the box on **All reviews**, and choose **Review** or press Enter. The guide writer builds the guide; then the review agent drafts comments, a summary, and a verdict. **Review agent**, under the link, starts at the review agent in Settings: pick another provider, model, effort, or machine for this review alone. A PR found on GitHub without a guide has **Guide writer** above **Build the guide**, starting at the guide writer in Settings, to pick the agent for that build alone.
5. On the review's Overview, choose **Start reading** and go through the chapters. Edit or remove the agent's comments, and add your own.
6. Open **Finish review**, pick a verdict, and choose **Submit to GitHub**.

For a local change, run `bb review` in the BB thread that made it, on any machine. See [Local changes and the command line](docs/guide.md#local-changes-and-the-command-line).

## Moving from Guided Review

Until 1.0.0 this plugin was Guided Review, with the id `guided-review`. BB keeps a plugin's data under its id, so Code Review Workspace is a new install beside it, not an update. Don't update Guided Review to 1.0.0: install Code Review Workspace beside it.

1. Submit or save any comment you're typing, and close Guided Review's pages.
2. `bb plugin disable guided-review`. It keeps its data; disabling it stops both plugins following your PRs and starting agents at once, and both registering `bb review`.
3. `bb plugin install git:github.com/AndrewBird81/bb-plugin-code-review-workspace@^1.0.0`
4. Open **Code Review Workspace** and check your reviews are there. `bb plugin logs code-review-workspace` says "Brought in the reviews from guided-review" when it copied them.
5. Then `bb plugin remove guided-review`, which can delete its data. Until then, you can go back by removing Code Review Workspace and enabling Guided Review.

What it copies, and what it doesn't: [What carries over from Guided Review](docs/guide.md#what-carries-over-from-guided-review).

## Learn more

- [The full guide](docs/guide.md): every screen, setting, and command in detail.
  - [Install and first run](docs/guide.md#install-and-first-run), [Updates](docs/guide.md#updates), and [Upgrading from older versions](docs/guide.md#upgrading-from-older-versions).
  - [Local changes and the command line](docs/guide.md#local-changes-and-the-command-line): every form of `bb review`.
  - [The review workspace](docs/guide.md#the-review-workspace), [Keyboard shortcuts](docs/guide.md#keyboard-shortcuts), and [Phone and iPad](docs/guide.md#phone-and-ipad).
  - [Whose turn](docs/guide.md#whose-turn): what brings a review back, Snooze, Rename, and notifications.
  - [Comments and Finish review](docs/guide.md#comments-and-finish-review).
  - [Customize your reviews](docs/guide.md#customize-your-reviews): every setting and its default.
  - [Data and access](docs/guide.md#data-and-access): what the agents can and can't do, and what they read.
  - [Troubleshooting](docs/guide.md#troubleshooting) and [Uninstall](docs/guide.md#uninstall).
- [docs/development.md](docs/development.md): building, testing, and the browser regression test.
- [docs/operations.md](docs/operations.md): updates, how often GitHub is read, and Needs You delivery, for whoever runs the BB server.
- [docs/devices.md](docs/devices.md): the phone, iPad, and foldable layouts in full.
- [docs/plugin-api.md](docs/plugin-api.md): for other plugins, `reviews.v1.status`, where each review stands, and `reviewThreadChanges`, which starts a review of a thread's changes.
- [DESIGN.md](DESIGN.md): the interface system.
- [PRODUCT.md](PRODUCT.md): what the plugin is for and its operating limits.
- [CHANGELOG.md](CHANGELOG.md): release changes.

## Credits and license

Maintained by [Andrew Bird](https://github.com/AndrewBird81). Code Review Workspace began as a fork of [notpritam/bb-plugin-guided-review](https://github.com/notpritam/bb-plugin-guided-review) (0.2.1) by [Pritam Sharma](https://github.com/notpritam), who wrote the original plugin.

- Inspired by [plannotator/guides](https://github.com/plannotator/guides). The viewer and generation workflow here run through BB.
- The icons are from Hugeicons' free set, copied into `components/ui/icon-data.ts` under its MIT license.

Released under the [MIT License](LICENSE).
Third-party template licenses and attribution: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
