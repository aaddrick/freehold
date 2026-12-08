# A failed command can still show the model images

Source: issue #32

- A command that exits non-zero and writes image paths to `$FREEHOLD_VIEW` gives the model its images and its exit code, and the request still succeeds.
- A session saved with a failed result that carries images resumes, and its requests succeed.
