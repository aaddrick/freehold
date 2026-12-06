# Keys and commands

The keys and slash commands available in the interactive TUI.

`Enter` sends. While the model is working, your message is delivered after its
next tool result. `Alt+Enter`/`Ctrl-J` adds a newline. `↑/↓` moves through
history; `↑` on an empty input while working takes back a queued message.
`Ctrl-R` searches history. `Esc`/`Ctrl-C` stops the turn and keeps the partial
text; `Ctrl-C` on an idle prompt clears the input, and `Ctrl-C` twice within
1.5 s quits. `Esc Esc` clears the input. `Ctrl-O` shows the full output of the running
or last command. `Ctrl-G` edits the input in `$EDITOR`. `Alt-P` switches model.
`Ctrl-B` moves the running command to the background (otherwise it moves the
cursor left). `Ctrl-L` redraws. `Ctrl-D` quits. `?` lists all of this.

`!cmd` runs a command and shares its output with the model; `!!cmd` runs it
without sharing. Slash commands: `/model`, `/effort`, `/thinking`, `/context`
(opens the transcript in `$EDITOR`), `/status`, `/resume` (`Ctrl-A` all
folders, `Ctrl-D` moves a session to `~/.freehold/trash`), `/new`, `/rename`,
`/copy`, `/export`, `/diff`, `/jobs` (background jobs and their status;
`/jobs kill ID` or `/jobs kill all` sends SIGTERM to the process group, then SIGKILL after 3 s), `/mcp`, `/skills`, `/hooks`, `/help`, `/quit`.
`/<skill> [args]` runs a skill. An unknown `/word` is never sent to the model.
