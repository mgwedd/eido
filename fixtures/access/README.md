# Access fixtures

The day an owner's Mac gets the access rules (ADR 0023). Everything in it is invented.

- `before-access-rules.sql`: a control database made by the gate as it was the commit before the access rules (f500eb4a). It holds one passkey, three pinned connectors, a signed access table with Things tools of mixed approval modes and one of them off, email rules signed and then changed, questions and reply tracking on, a signed kind that eido itself had to ask about, and three proposals that wait. The passkey's private half was thrown away.
- `before-access-rules.json`: the protected record that belongs to that database, what its connectors and core answer, a list of calls, and what that gate answered to each (`before`).
- `make-before-access-rules.ts.txt`: the test that made both, with that gate's own code. It is a `.txt` file because it does not build against the code of today; its first lines say how to run it again.

`packages/gate/src/internal/access/migration.test.ts` opens the database with the gate of today, makes the same calls and compares.
