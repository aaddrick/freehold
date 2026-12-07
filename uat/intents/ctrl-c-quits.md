# Ctrl-C quits

Source: docs/keys-and-commands.md, issue #19

- On an idle prompt, Ctrl-C clears whatever is typed and shows a hint to press it again.
- A second Ctrl-C within the window quits with exit code 0 and prints how to resume the session.
- A second Ctrl-C after the window doesn't quit; it starts a new window instead.
- After `/new` or `/resume`, the resume hint names the session that was open when you quit.
