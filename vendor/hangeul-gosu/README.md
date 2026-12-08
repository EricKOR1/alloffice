# hangeul-gosu (vendored)

The document engine of [hangeul-gosu](https://github.com/yoorrard/hangeul-gosu), version 3.6.1,
read at commit `c04884048e776785e9a146767b0908640e0ea742`. MIT License, Copyright (c) 2026
유영재 (yoorrard); the license is `LICENSE` beside this file and in the app's NOTICE.

The HWP editor runs `tools/build.py` on a JSON document design (`docs/spec.md`, parts in
`docs/parts.md`) that the AI panel writes, and opens the HWPX it makes. It runs the bundled Python
by its full path, without a shell, in an empty temporary folder; the design is a file there and
may not name other files (`apps/hwp/src/main/designed-document.ts`).

Taken unchanged: `engine/`, `tools/*.py` and `tools/*.json` (`build.py` and the checks it runs),
`presets/`, `assets/` (Lucide icons, ISC, `assets/LUCIDE-LICENSE.txt`), `template/` (the empty
HWPX the engine starts from), `docs/spec.md`, `docs/parts.md`, `LICENSE`, `VERSION`. Left out:
samples, rules, references, the renderer setup and its copy of the rhwp engine (the editor measures
pages with its own), installers and the MCP and skill packaging.

To update: copy the same paths from a new commit and change the commit above.
