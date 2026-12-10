# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root: the one glossary of this repo.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in.

The skill `domain-modeling` extends both when a term or a decision actually gets resolved.

## File structure

One context, so one glossary and one directory of decisions:

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-mandant-gleich-instanz.md
│   └── 0002-workspace-im-core.md
└── packages/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for the skill `domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0002 (the workspace lives in the core), but worth reopening because…_
