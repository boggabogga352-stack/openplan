# `openplan-kit`

Reusable OpenPlan client library and session data model for Rune applications.

- **Connection (`client`, `local_service`, `pairing`):** discovers a local OpenPlan server (`http://127.0.0.1:4096` or `service.json`), sends HTTP reads/writes on background worker threads, subscribes to `/api/event` live updates, and wakes the Rune window via `rune::Waker`.
- **Model (`model`, `project`, `session_ops`):** parses OpenPlan sessions, transcripts, messages, tool calls, permissions, questions, inbox queues, compactions, and projects into plain Rust structs.
