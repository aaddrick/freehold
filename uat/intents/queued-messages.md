# Messages sent while the model is working are queued

Source: docs/keys-and-commands.md

- A message sent while the model is working is delivered after its next tool result, together with that result.
- ↑ on an empty input while the model is working takes back the queued message: it goes back into the input and is not delivered.
