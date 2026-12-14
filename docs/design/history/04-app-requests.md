## History

- **A stored app request kept no refusal code** (decision changed 2026-12-14). Before: "No schema change; solo and enterprise behave the same." The controller carried the code of a refusal but `markAppCommandRequest` stored only `handled_at` and `refusal`.
