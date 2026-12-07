# The TUI starts on a clear screen

Source: issue #28

- When the TUI starts in a terminal that already has output on it, the banner is drawn at the top of a clear screen, not under that output.
- The output that was on screen moves into the terminal's scrollback, in order. Nothing that was there before freehold started is erased.
