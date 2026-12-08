# Images named in a prompt are sent to the model

Source: issue #30

- When a prompt names an image file (PNG, JPEG, GIF or WebP) that exists, the image is sent to the model along with the prompt's text as typed.
- The path can be written the way a terminal pastes a dragged-in file: absolute, relative to the working folder, starting with `~`, in quotes, or with backslash-escaped spaces.
- The user sees which images were attached: a line in the TUI, and on stderr in a headless run.
- It works in the TUI, headless (`-p`, and `-p -` from stdin), for a message queued while the model is working, and with other providers.
- An image that doesn't exist yet stays plain text, with no warning.
- A file too large to send, or one named like an image that isn't one, is not sent. The prompt still goes, and the user sees a warning saying why.
