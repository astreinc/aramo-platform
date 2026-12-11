# Vendored npm packages

`free-email-domains-1.9.47-aramo.1.tgz` is the published `free-email-domains@1.9.47`
(MIT) with one change in `scripts/postinstall.mjs`: when the install-time
refresh of its domain list fails (HubSpot intermittently answers 403 to CI
runners), the script warns and keeps the `domains.json` the package already
ships (12572 domains) instead of exiting 1 and failing `npm ci`.

Every Dockerfile that runs `npm ci` copies this folder next to the lockfile.
To update: `npm pack free-email-domains@<v>`, re-apply the same catch change,
bump the version suffix, repack here, and point package.json at the new file.
