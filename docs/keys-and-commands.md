# Keys and commands

The keys and slash commands available in the interactive TUI.

`Enter` sends. While the model is working, your message is delivered after its
next tool result. `Alt+Enter`/`Ctrl-J` adds a newline. Pasted text goes in
with its line breaks and waits for `Enter` (in terminals with bracketed paste,
which most have). `↑/↓` moves through history; `↑` on an empty input while
working takes back a queued message.
`Ctrl-R` searches history. `Esc`/`Ctrl-C` stops the turn and keeps the partial
text; `Ctrl-C` on an idle prompt clears the input, and `Ctrl-C` twice within
1.5 s quits. `Esc Esc` clears the input. `Ctrl-O` toggles the full output of the
running or last command. `Ctrl-G` edits the input in `$VISUAL` or `$EDITOR`.
`Alt-P` switches model. `Ctrl-B` moves the running command to the background
(otherwise it moves the cursor left). `Ctrl-L` redraws. `Ctrl-D` quits (twice
while the model is working; with text typed it deletes a character). `?` on an
empty input lists all of this.

To show the model an image, name the file in your message, or drag it into the
terminal. A PNG, JPEG, GIF or WebP file that exists is sent with the message,
and a line under it says which images were attached. See
[Images](running.md#images).

The input edits like a shell: `Ctrl-A`/`Ctrl-E` start and end of line,
`Ctrl-F` right, `Alt-B`/`Alt-F` or `Ctrl`/`Alt` with `←`/`→` a word left or
right, `Ctrl-U`/`Ctrl-K` delete to the start or end of the line, and
`Ctrl-W`/`Alt-Backspace` delete a word.

While the input starts with `/`, the commands and skills that match what's
typed are listed under it and narrow with each character; skills are marked as
such. `Tab` fills in the match, and further `Tab`s step through the others.
`Enter` sends what's typed, so completing never runs anything on its own.

`!cmd` runs a command and shares its output with the model; `!!cmd` runs it
without sharing. Slash commands: `/model [id]` (including `NAME/model`),
`/effort [level]`, `/thinking`, `/context` (opens the transcript in the same editor),
`/status` (or `/usage`), `/resume` (`Ctrl-A` all folders, `Ctrl-D` moves a
session to `~/.freehold/trash`), `/new` (or `/clear`), `/rename <title>`,
`/copy`, `/export [file]`, `/diff`, `/jobs` (background jobs and their status;
`/jobs kill ID` or `/jobs kill all` sends SIGTERM to the process group, then
SIGKILL after 3 s), `/mcp`, `/skills`, `/hooks`, `/agents`, `/help`, `/quit`
(or `/exit`). `/<skill> [args]` runs a skill. An unknown `/word` is never sent
to the model.
