# opencode-projectid-fix

Fixes OpenCode setting the wrong project id to sessions.

Primarily made for my [opencode-sandbox](https://github.com/Antiquete/opencode-sandbox),
which is where I first noticed the bug.

## The bug (upstream OpenCode)

OpenCode derives a project id from the folder path, or from its git remote when
git resolution succeeds ([#57985](https://github.com/anomalyco/opencode/issues/57985)).
The same folder can end up with both ids: two project rows, sessions silently
split between them, older sessions missing from the list
([#64049](https://github.com/anomalyco/opencode/issues/64049),
[#59371](https://github.com/anomalyco/opencode/issues/59371)).

## The fix

The plugin merges every duplicate row into the most recently active one,
re-pointing sessions and related tables first, then deleting the empty
duplicates. It runs automatically at service start and on relevant bus events
(debounced).

## Requirements

OpenCode V2

## Install

Copy this folder into your plugins directory and reference it by absolute path
in `opencode.jsonc`:

```jsonc
"plugin": ["/root/.config/opencode/plugins/opencode-projectid-fix"]
```

