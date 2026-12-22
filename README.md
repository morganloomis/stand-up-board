# stand-up board

A web app for the stand-up voice ticket kit. It shows
the tickets of every GitHub repo that has stand-up installed, by OpenSpec stage, and lets you:

- answer Claude's questions with a tap (buttons, or checkboxes when several answers fit);
- approve a proposal, so Claude can write the design, specs and tasks;
- approve a ticket you've tested, or send notes back;
- swipe through everything that needs you in **Review**: right to approve or take Claude's pick,
  left to put it off until you next open the deck;
- hear any card read aloud.

Approving here only marks a ticket approved. The next Claude session archives it, with the specs
synced, as the kit's rules say. The board sends no notifications: Claude's questions reach you once,
in your Claude chat, and show here too.

## Use it

1. Open the board's page in Chrome or Edge, on your phone or PC, and choose **Install**.
2. Make a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new):
   repository access to the repos with stand-up only; permissions **Contents: read and write**
   (Metadata read-only is added for you). Pick an expiry; the board reminds you a week before.
3. Paste it in **Settings**. It stays in that device's browser storage and is sent only to
   `api.github.com`. **Forget this device's token** removes it.

## What's in here

Plain HTML, CSS and JavaScript modules, no build step and no third-party code. This repo is
published from `board/` in the stand-up repo, where its tests live; change it there.
