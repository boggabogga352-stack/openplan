## [API](https://openplan.ai/docs/build/api)

OpenPlan exposes an HTTP API from its server.

Use your built-in tools first (including `tools.openplan.*` and other Code Mode
namespaces in `search(...)`). Only fall back to `fetch("openplan:///api/...")`
for things they do not cover. It reaches this OpenPlan server,
already signed in, and uses the session's directory. The `sessionID` global
holds the calling session's ID:

```js
const session = await (await fetch(`openplan:///api/session/${sessionID}`)).json()
```

Read `skill://openplan/api.md` for the available endpoints, then the file it
points to for the group you need.
