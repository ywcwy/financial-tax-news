# Issue tracker

Specs and tickets live in GitHub Issues for `ywcwy/financial-tax-news`. Verify the target with `gh repo view --json nameWithOwner` before publishing. Use `--repo ywcwy/financial-tax-news` to target this repository explicitly.

- Publish a spec or ticket with `gh issue create --title … --body-file …`. Apply the label requested by the invoking skill.
- Read issues and comments with `gh issue view <number> --json number,title,body,labels,comments`.
- List or filter issues with `gh issue list`, and update labels with `gh issue edit`.
- Link child issues and blockers using GitHub sub-issues and issue dependencies. Use explicit issue references in the body if those features are unavailable.

**PRs as a request surface: no.**
