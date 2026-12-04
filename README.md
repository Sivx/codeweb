# codeweb

A coding agent that runs on a ChatGPT web subscription. It drives chatgpt.com in
your installed Chrome and runs the commands and patches the model writes, inside
a folder you choose.

> **Use at your own risk.** See the [Disclaimer](#disclaimer).

## Run it

Needs Node 20+, Google Chrome (or Edge) and a ChatGPT account. `npm install`
fetches one small package and no browser.

```bash
git clone https://github.com/Sivx/codeweb.git && cd codeweb
npm install
npm start                     # asks which project folder to work in
npm start ~/my/project /yolo  # or name it, plus any flags
```

The first time, Chrome opens: log in to ChatGPT, then press Enter in the
terminal. The login is kept in `~/.codeweb/profile`. Then type tasks at the `>`
prompt. Each one runs until the model says `DONE`, and you stay in the same chat
for follow-ups. If you close the Chrome window, codeweb reopens it on the same
chat and carries on. Temporary chats can't be reopened, so it starts a new one.

While a task runs you can keep typing. Each line you enter is queued and sent
with the model's next turn, after the current reply or command finishes.
Press **Esc** to stop: it presses ChatGPT's Stop or kills the running command,
and anything you queued goes out right away so the task carries on in the new
direction. With nothing queued, Esc returns you to the `>` prompt, and your
next message tells the model it was stopped.

| In a session | |
| --- | --- |
| `/new` | start a fresh chat |
| `/reseed` | re-send the files after you've edited them yourself |
| `/yolo` | turn confirmations on or off |
| `/files` | show which files would be sent |
| `/exit` | quit (Ctrl-D works too) |

| Options | |
| --- | --- |
| `-C, --dir <path>` | project folder (or just give it first) |
| `-r, --resume` | continue this folder's last chat |
| `-y, --yolo` | don't ask before running commands |
| `--max-turns <n>` | round trips per task (default 30) |
| `--timeout <s>` | per-command timeout (default 60) |
| `--channel <c>` | browser: `chrome` (default), `msedge` |
| `--headless` | no window (expect bot checks) |
| `--url <u>` | start from this chat URL, e.g. `https://chatgpt.com/?temporary-chat=true` |

A task given on the command line runs first. If stdin isn't a terminal, codeweb
runs that one task and exits.

## How it works

The first message sends a short system prompt (`prompt.md`) plus your smaller
files. The model replies with ` ```sh ` blocks, which run in one persistent
bash, and ` ```patch ` blocks in OpenAI's V4A format. All the results go back
in a single message, with long output trimmed and saved under
`<project>/.codeweb/out/`.

For anything on the web, the model uses `browse` (`bin/browse`, on the shell's
PATH): it opens a second Chrome window, with its own profile, and drives it by
command: `browse go <url>`, `look` (headings and numbered controls), `query
'css'`, `click 3` (or a selector), `type 2 hello`, `press Enter`, `text`,
`shot`, `back`, `tabs`, `js`. `browse pick` lets you click an element in the
window; the model gets its selector and HTML, and it becomes `$0`. The
window stays open between turns and you can use it too: solve a bot check, log
in, or go somewhere yourself, and the model sees it on its next `look`. It
closes when codeweb exits.

`AGENTS.md` in your project folder is the model's memory. It goes first in
every new chat (in full, whatever its size), and the model is told to patch it
when it learns something worth keeping: how to build and test, conventions,
your preferences. You can edit it yourself too; `/new` or `/reseed` picks up
the changes.

Safety: each block is shown and confirmed first (`y`/`n`/`a`ll/`q`uit). A deny
list blocks things like `sudo`, `rm -rf /`, pipe-to-shell and `git push`, even
with `--yolo`. Patches can't write outside the project folder. Shell commands
are only screened, not sandboxed.

## When ChatGPT changes

- **Typing:** `findComposer()` tries the selectors in `COMPOSER_HINTS`, then
  falls back to finding the message box by shape. It prints a note when only
  the shape matched; add the new markup to the list.
- **Reading:** `readReply()` rebuilds the reply's markdown from the page, taking
  code from the `<code>` element so it's exact. `test/fixture-2026.html` is a
  real reply to compare against when the markup changes.
- **Everything else:** the send, stop, reply and login selectors are at the top
  of `harness.mjs`.

`npm test` runs the suite. The browser tests use your installed Chrome.

## Disclaimer

codeweb is an unofficial tool, not affiliated with or endorsed by OpenAI.
Automating chatgpt.com may break OpenAI's Terms of Use and the rules of whoever
owns the account or computer you run it on. It sends your files to ChatGPT and
runs commands written by an AI on your machine.

**You use it entirely at your own risk and accept full responsibility** for any
consequences, including account suspension, policy violations, data loss or
damage. It is provided "as is", without warranty of any kind, under the MIT
license (see `LICENSE`).
