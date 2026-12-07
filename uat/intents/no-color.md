# NO_COLOR turns off color in the TUI

Source: issue #13, https://no-color.org

- With `NO_COLOR` set to a non-empty value, the TUI draws no color anywhere: not the banner, prompt, hints, replies, tool and shell output, notices or pickers.
- Bold, dim and the inverse-video cursor still show, so the prompt stays usable.
- Color in a command's own output is dropped too.
- With `NO_COLOR` unset or set to an empty string, the TUI draws in color as usual.
