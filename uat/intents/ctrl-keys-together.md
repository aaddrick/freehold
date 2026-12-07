# Ctrl keys work when they arrive with the next keys

Source: issue #17

- A Ctrl key does what it does on its own even when it reaches freehold in the same read as the keys after it: with `ac` typed, Ctrl-B and `b` in one write leave `abc` in the input, and with `x` typed, Ctrl-A and `y` in one write leave `yx`.
- Ctrl keys in such a read are never inserted into the input as text.
