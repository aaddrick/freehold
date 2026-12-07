# Redrawing and switching sessions keep the scrollback

Source: issue #29

- Ctrl-L keeps the terminal's scrollback from before freehold started: scrolling up still shows the shell output, in order.
- Starting a new session with `/new` or switching to another with `/resume` keeps it too.
