# stand-up board

A web app for the stand-up voice ticket kit. Choose a project, which is any GitHub repo with stand-up
installed, and it shows that project in tabs. The project list says how many things need you in
each, and the board opens on the project you used last.

A project without tickets isn't shown, and archived tickets don't count. It is back as soon as it has one: **New ticket** on the project
list can add the first, since its form lists every project. A project whose tickets couldn't be read stays, and says so. **Whole week** still
counts the time that was logged on a project without tickets.

**Tickets** shows the project's tickets in eight columns: Triage, Proposal, Artifacts ready, Feedback, My list, Testing,
Approved and Canceled. A ticket Claude is working on is on none of them until it needs you or is ready to
test. It lets you:

- see what a ticket waits for: its card names the tickets it needs first, and its page lists them all with where each stands.
  It stops waiting once the other one is in Testing;
- read a ticket's conversation from top to bottom, the oldest entry first;
- tick your own checks, the tasks marked **Maintainer:**, in a ticket's task list. A few ticks close together are saved as one
  commit. Claude's tasks are grayed out, and so is the whole list while Claude is on the ticket. When the work is on a
  branch that isn't merged yet, the list and your ticks are that branch's, and the page says so;
- add a ticket with **New ticket** on the Tickets tab: a title, details and a priority. It starts in Triage, and Claude writes
  its draft proposal at the next stand-up. What you type stays on the device until it is saved;
- keep what only you can do on **My list**: a project ticket that waits for you to find a file or record a video, and to-dos of your own. Each says what there is to do.
  **Done**, on its page, on its card or by swiping right, puts a project ticket back in the column it came from, and deletes one of your own, both files in one
  commit. There are a few seconds to undo, and it never deletes a ticket that has a change behind it or anything else in its folder;
- put something on My list from **New ticket**, with the tick under Priority. Claude does nothing with it. It is a file in the project's repo, so keep private details out;
- move a ticket to another column from the status at the top of its page, with a line to say why and a few seconds to undo.
  From then on it stays there: an OK you gave before doesn't move it on;
- answer Claude's questions with a tap (buttons, or checkboxes when several answers fit), or in your own words;
- approve a proposal, so Claude can write the design, specs and tasks;
- approve a ticket you've tested, or send notes back;
- swipe through everything in the project that needs you in **Review**: first Feedback, then Proposal, then Testing, the
  same tickets as in those columns. Right approves or takes Claude's pick, left puts it off until you next open the
  deck. Open a ticket from its card and go back, and you are on the same card, or on the next when you dealt with it there.
  Each card starts with its column and what it waits for, and ends with the latest entry of the conversation;
- answer on the card itself, with a few seconds to undo. A proposal's open questions come one at a time. Answering them
  isn't the OK; swiping right is, and it takes Claude's picks for the ones you left;
- review one column at a time, from **Review** on the column or the list above the card. On a ticket that is ready to build,
  right gives it your go: it leaves the board, in progress, even when its build can't start yet, and Claude asks once more
  before it builds. Its page says when you approved it, and moving it back to Artifacts ready there takes the go back. Where
  there's nothing to decide, right opens the ticket;
- hear any card read aloud.

The board never shows a ticket that is out of date. It asks GitHub what changed, shows the tickets that didn't at once, and
each of the others as it is read, eight files at a time. A bar under the tabs shows how far it is, and until it is
done the counts say "so far". With no connection it shows everything as last read, with a line that says so.

What you tap is saved at once as a commit marked `[skip ci]`, so GitHub runs nothing for it. The next push without the mark checks every ticket.

**Timesheet** shows the project's time for a week from Sunday, one line for each day with its conversation total and its machine
total. Tap a line for the single starts and ends, and one of those for its ticket and note. **Whole week**, on the
project list, shows every project: a line for each one under each day.
A past day that isn't in the log has a line too: **Not logged yet**, or **Logged until 6:35 PM** beside its totals when only part of it is in.
Calls and chats come in overnight, so yesterday counts from 6 AM.
The two kinds are never added together, because a build can run while you talk. The kit writes the time to
each repo's `time-log` branch (its WORKFLOW.md, "Time"); the board only reads it.

Addresses in a ticket's text are links. In Chrome on an Android phone, a link to a Claude page (`claude.ai`) asks for the
Claude app and opens the web page when the app doesn't, and **In Chrome** beside it opens the page in the browser, for what
works only there. Everywhere else it is a plain link, in a new tab.

A block of code under a comment has a button that copies it exactly, such as **Copy Maya code**: on the review card without the code,
and on the ticket's page with it.

**Open PRs** lists the project's open pull requests. Tap one to open it on GitHub; the board never
changes them.

Approving here only marks a ticket approved. The next Claude session archives it, with the specs
synced, as the kit's rules say. The board sends no notifications: Claude's questions reach you once,
in your Claude chat, and show here too.

## Use it

1. Open the board's page in Chrome or Edge, on your phone or PC, and choose **Install**.
2. Make a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new):
   repository access to the repos with stand-up only; permissions **Contents: read and write**
   and **Pull requests: read-only** (Metadata read-only is added for you). Pick an expiry; the board reminds you a week before.
3. Paste it in **Settings**. It stays in that device's browser storage and is sent only to
   `api.github.com`. **Forget this device's token** removes it.

A token you already have can be changed under
[your fine-grained tokens](https://github.com/settings/personal-access-tokens): add the pull request
permission, or a new project's repo.

## What's in here

Plain HTML, CSS and JavaScript modules, no build step and no third-party code. This repo is
published from `board/` in the stand-up repo, where its tests live; change it there.
