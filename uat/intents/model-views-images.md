# The model can look at an image file itself

Source: issue #31

- Each command the model runs in the foreground has `$FREEHOLD_VIEW`, the name of a file. Image paths written to it, one per line, come back to the model as images with that command's result.
- A relative path is taken from the session's working folder.
- PNG, JPEG, GIF and WebP images work, with any provider.
- A path that is missing, too large or not an image comes back to the model as a line naming the file and the reason, and the request still succeeds.
- The user sees which images the model looked at: a line in the TUI, and on stderr in a headless run.
- The model's system prompt tells it about `$FREEHOLD_VIEW`.
- Images already in the context count toward what one request can carry. Once that is full, a new image from the user or the model is refused with a reason, and the request still goes.
