# History: 4. Agents: scope gate, size gate and sync before push

- **Sync only after the builder exits** (decision changed 2026-12-13, "The base is merged before the builder starts"). Before: the implement run merged the base (`syncBase`) only after the builder exited, so a builder on a branch behind the base ran `git merge` itself and stopped on a base change under the read-only `.claude/`. Now the factory merges the base before the builder starts and `syncBase` is the check after it.
