# Change plan: git-mirror, spec version 2 to 3

Request: http://127.0.0.1:3002/requests/f375ab3c-5806-4964-9c39-e9a38f15d65c

Why it changed: The agreed example phrases name example-owner repos that GitHub does not have, so they can never be answered through puddlerouter; they now name public puddle-works repos.

## What changed

- acceptanceCriteria, changed: AC1: Asked "mirror status puddle-works/git-mirror", it answers the remote head of the target branch, the repo's visibility and whether it matches the last recorded publish (was: AC1: Asked "mirror status example-owner/swamp-dotfiles", it answers the remote head of the target branch, the repo's visibility and whether it matches the last recorded publish)
- acceptanceCriteria, changed: AC2: Asked "mirror status puddle-works/puddle-tooling", it answers the same for puddle-works/puddle-tooling (was: AC2: Asked "mirror status example-owner/dotfiles", it answers the same for example-owner/dotfiles)
- recipe.examples, added: mirror status puddle-works/git-mirror
- recipe.examples, added: mirror status puddle-works/puddle-tooling
- recipe.examples, removed: mirror status example-owner/swamp-dotfiles
- recipe.examples, removed: mirror status example-owner/dotfiles

## What it affects

- acceptanceCriteria: Write a test (or a manual check) for each added or changed criterion first, and drop the tests of a removed one. The acceptance map beside this request's outcome spec (acceptance.json) is rewritten in review.
- recipe.examples: spec/app-spec.json's recipe now follows it. Widen or narrow the recipe workflow's pattern; readiness checks each phrase again.

## Every revision

- Agree with the user any change to inputs, settings, output or delivery in spec/app-spec.json; do not guess.
- Update the app's section of CLAUDE.md (purpose, inputs, settings, out of scope) and the README to match.
- Keep git-mirror.app-definition.json, at the repo's root, in step with the app's settings: it lists each one and whether it is secret, ships in the package (the manifest's additionalFiles), and readiness checks it against the type. An app built before app definitions has none: write it as docs/contracts/app-definition.md in the Factory says, and list it in additionalFiles.
- Bump the manifest's version.
- Change the finished code only where this plan says; keep everything else as it is.
