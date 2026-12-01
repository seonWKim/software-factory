# Replaced 2026-12-02 (issue #949): the setup link built from the configured repo

`setup_url` of `GET /api/v1/rules` was built from `settings.repo` (the owner's target repo) when `plugins.issues` was `github`, else null. For a project other than the factory the link was a 404; with the local issues plugin there was no link and the page said "The setup guide is in the factory's docs folder." Replaced by one fixed URL to the guide in the factory's repository (current decision at the top of 09-dashboard-rules.md).
