# Security policy

## Supported versions

QueryBudget is in early development. Security fixes go into the latest release only.

| Version | Supported |
| ------- | --------- |
| 0.1.x   | yes       |

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Only the maintainers can see the report.

Please include:

- the affected package (`@querybudget/*`, the Python package, or the GitHub Action) and its version;
- what an attacker can do, and under which conditions (for example a malicious capture file in a fork's pull request);
- steps to reproduce, ideally a minimal capture file or a test.

You can expect an acknowledgement within 7 days. Once a fix is ready, we'll agree on a disclosure date with you, and you'll be credited unless you prefer otherwise.

## Scope

These are in scope:

- leaking parameter values, credentials, connection strings or error messages into capture files, baselines, reports, logs or PR comments;
- executing captured statements, or running anything other than `EXPLAIN` during plan collection;
- injection through capture or plan files: workflow commands, Markdown or HTML in PR comments, or terminal escape sequences;
- the GitHub Action requesting or using more permissions than documented.

These are out of scope:

- schema or table names appearing in reports, which is by design;
- deliberately enabled debug options (`capture.sql: "raw"`, `capture.errorMessages: true`);
- vulnerabilities in dependencies with no impact on QueryBudget (report those upstream).

The design is described in [docs/security.md](docs/security.md).
