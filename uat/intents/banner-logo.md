# The TUI banner shows the freehold logo

Source: issue #10

- The banner at the top of the TUI shows the name as a pill, `◖ freehold ◗`, with "freehold" on a colored background, followed by the model and reasoning effort.
- When the terminal has no color (`NO_COLOR` is set or `TERM=dumb`), the banner shows plain `freehold` without the pill edges.
- The banner still shows the project folder and the session.
