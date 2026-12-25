# Access fixtures

The day an owner's Mac gets the access rules (ADR 0023). Everything in it is invented.

- `before-access-rules.sql`: a control database made by the gate as it was the commit before the access rules (f500eb4a). It holds one passkey, three pinned connectors, a signed access table with Things tools of mixed approval modes and one of them off, email rules signed and then changed, questions and reply tracking on, a signed kind that eido itself had to ask about, and three proposals that wait.
- `before-access-rules.json`: every text that gate hashed (`texts`), the protected record that belongs to that database, what its connectors and core answer, a list of calls, and what that gate answered to each (`before`).
- `make-before-access-rules.ts.txt`: the test that made both, with that gate's own code. It is a `.txt` file because it does not build against the code of today; its first lines say how to run it again.

The files hold no hash, key, signature or random value, which a secret scanner could not tell from a real one. A name in double braces stands for each: `{{sha256 row 2}}` is the hash of the text `row 2`, and `{{signature things}}` is the passkey's signature over the text `challenge things`. `packages/gate/src/internal/access/before-rules.test-support.ts` makes them from those texts with a passkey made for the run, and uses none of the gate's own code for it.

`packages/gate/src/internal/access/migration.test.ts` opens the database with the gate of today, makes the same calls and compares.
