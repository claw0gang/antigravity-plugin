# Protocol fixtures

The 1.1.28 and 1.2.2 streams are synthetic [headless CLI](https://antigravity.google/docs/cli/headless/) examples. They exercise explicit model and conversation checks, step indexes, repeated active steps, terminal events and a single result. The second also includes extra metadata. Fixtures cannot establish native execution or effective account identity.

`1.5.26/startup-error.ndjson` is the sanitized, structurally exact pre-init ERROR from a credential-free loopback-only native observation on 2026-12-08. The synthetic missing-agent name and error text are retained only as a fixture category. This is not original live stdout or a runtime version pin. No init, conversation, turns, usage or payload existed. Exit 1 is tested separately by the process fixture.
