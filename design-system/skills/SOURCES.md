# Sources

Copied by hand on 2026-12-12 (RFC 0030, approved by the owner that day). `tests/design-skills.test.ts` fails when a file here differs from its SHA-256 below, is missing, or is not listed.

To update one: read the whole new file and its diff first, leave out anything that tells an agent to download, run a program, send data or turn off a check, then change the commit and the hash here. Nothing updates itself.

## emil-kowalski

- Repository: https://github.com/emilkowalski/skills
- Commit: `8191efe18fc813cc77854c0b7dc10960d18130fa`
- Licence: MIT (`emil-kowalski/LICENSE`)

| File | Path in the repository | SHA-256 of our copy | Changed |
|---|---|---|---|
| `emil-kowalski/LICENSE` | `LICENSE` | `4ff5bdb7887ec1435c9cab0e8d1a7caee704d894d65c2a008ccc68b1cc2f260b` | no |
| `emil-kowalski/emil-design-eng/SKILL.md` | `skills/emil-design-eng/SKILL.md` | `890c640904144ceb5ebc6cd6ba82453fb2f35f9df2b3dec14930c42a2f11e4d7` | no |
| `emil-kowalski/review-animations/SKILL.md` | `skills/review-animations/SKILL.md` | `2528efb498ee4740a33039c2101b5aa2b800deeb969bf87c28fb20daac062b1a` | no |
| `emil-kowalski/review-animations/STANDARDS.md` | `skills/review-animations/STANDARDS.md` | `2d2c28e9fe98dd55a879bafa1684827c812eb31f6b63fe578141d3978ddc664e` | no |
| `emil-kowalski/find-animation-opportunities/SKILL.md` | `skills/find-animation-opportunities/SKILL.md` | `57ddad0d9e50785571717619d3f1757219bdd70c972492f400e84c9736c869e4` | no |
| `emil-kowalski/break-ui/SKILL.md` | `skills/break-ui/SKILL.md` | `31f8e9444a89707380edb4969a476bfc55801cd18f72c5b0870912a68f8d2387` | no |
| `emil-kowalski/break-ui/CATALOG.md` | `skills/break-ui/CATALOG.md` | `80522dcc81039bf317bce5adcb7b499e9d9da3c98952abb4dfb34ba6c1c32360` | no |

## vercel

- Repository: https://github.com/vercel-labs/web-interface-guidelines
- Commit: `434b7f91364665f2f733b310ec54809bf8f37937`
- Licence: MIT (`vercel/LICENSE`)

| File | Path in the repository | SHA-256 of our copy | Changed |
|---|---|---|---|
| `vercel/LICENSE` | `LICENSE` | `6cd1609c9c12233507cdd2ce0d32e9a721e3c27494951be06b90090deeeb7af2` | no |
| `vercel/command.md` | `command.md` | `d246b026f4f29b5823a9cc857f9edf3d2507002e055e32040cadeaf3b38e0234` | no |

## impeccable

- Repository: https://github.com/pbakaus/impeccable
- Commit: `b1f13fb119aae2a19c84545bc2f57d71c6cd2a20`
- Licence: Apache-2.0 (`impeccable/LICENSE`)

| File | Path in the repository | SHA-256 of our copy | Changed |
|---|---|---|---|
| `impeccable/LICENSE` | `LICENSE` | `02bb8c3b4e70190e3986c0404ad2fd8d639b4f534252d82379cc1b502b6d1812` | no |
| `impeccable/NOTICE.md` | `NOTICE.md` | `8c71f64b2cfcfedcb927ae7e3ef2220279f5c516611d3f5487b291add8cc1308` | no |
| `impeccable/operate.md` | `skill/reference/operate.md` | `8bbead38271e149f6e33e7dcf45fbdf9ef44b2333a50fdf2442b7f63f3faf0d1` | no |
| `impeccable/polish.md` | `skill/reference/polish.md` | `dc61aa4bb6879aa2fdbc13bd19ef47a3ec921d8e3c31a3d68853267ae27a78c7` | yes, original `7155724281bc6bf500d515796c46e7227651782e01ac940e5e6ba5c5c1f47cb0` |
| `impeccable/layout.md` | `skill/reference/layout.md` | `a12f3f39d65c4e527ea08f8500b1d779f04a5ced1b71a6e430218c1d1607c7fb` | yes, original `14ba132b6168bf0a7498f8c3fbbb41b73ff704da5dc3688fd842807446e54a05` |
| `impeccable/critique-rubric.md` | `skill/reference/critique-rubric.md` | `ba070404e3f61c62b40c25a5d096b803825408de12a0fbb559b1587c89692866` | no |

## What we changed in Impeccable

Its program is downloaded from the internet, its hooks run it on every edit, and it can upload reports, so every step that uses it is removed. Nothing was added except the notice on the first line of each changed file.

- `polish.md`: removed the `impeccable shot`, `measure align` and `critique-storage` steps (section 2 and the end of section 5), and the sentence that follows `impeccable context` and its hooks and skips a second check when a hook is active.
- `layout.md`: removed the `impeccable detect` command, the two lines that rerun its scan, the hand-off to the `impeccable polish` command, and the live-mode parameters. The mechanical scan stays as a check by eye.

The other files are unchanged copies. `NOTICE.md` is Impeccable's own; it covers parts of that repository we did not copy.
