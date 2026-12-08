# Typing / offers the commands and skills that match

Source: issue #27

- While the input starts with `/`, the commands and skills that match what's typed are listed under the input, and the list narrows with each character.
- Skills are offered too, marked as skills, and are in the list only where `/NAME` would run one.
- The list goes away when nothing matches what's typed, or when the line stops starting with `/`.
- The match `Tab` fills in is marked in the list. `Tab` fills the input with the marked match; with more than one match, later `Tab`s step through them.
- `Tab` when nothing matches inserts two spaces, as it does when nothing is being completed.
- `Enter` sends what's typed; it doesn't run the marked match, so an unknown `/word` is still unknown.
- Completing changes the input only: nothing is sent to the model and nothing is run before `Enter`.
