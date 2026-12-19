# Security Policy

<!-- Adapted from itsrealfortune/module-template SECURITY.md (MIT, see THIRD_PARTY_NOTICES.md). -->

## Supported Versions

Security fixes are prioritized for the latest published release.

## Reporting a Vulnerability

Please report vulnerabilities privately.

Preferred channel:

- Open a private GitHub security advisory for this repository
  (https://github.com/fox3000foxy/chelsea-core/security/advisories).

If advisory tooling is unavailable, open an issue with minimal details and request private contact.
Do not include exploit details or sensitive information in a public issue.

## What to Include

Please include:

- A clear description of the issue
- Impact assessment
- Reproduction steps or proof of concept
- Affected versions
- Suggested remediation if available

## Disclosure Process

- We will acknowledge receipt as soon as possible.
- We will validate, triage, and work on a fix.
- We may request additional technical details.
- We will publish a patch and release notes after remediation.

## Native-code note

Chelsea loads a native addon (`chelsea_node.node`) and model files supplied
by the caller. Only load addons and models from trusted sources. See the
license audit in ROADMAP.md before redistributing any build.
