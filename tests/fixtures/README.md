# Test fixtures

All fixtures are fake. No real session ids, paths, prompts, costs or OpenCode rows.
Replace the Claude ones with real redacted captures once a human has run
`scripts/spike/capture.sh` (see its header); tests must keep passing against either.

| File | Label | Source | Date |
|------|-------|--------|------|
| `statusline-full.json` | synthetic - from docs | https://code.claude.com/docs/en/statusline ("Full JSON schema", "Rate limit usage"). Both `rate_limits` windows present. | 2026-12-15 |
| `statusline-five-hour-only.json` | synthetic - from docs, derived (`rate_limits.seven_day` deleted from `statusline-full.json`) | same page; docs say each window may be independently absent | 2026-12-15 |
| `statusline-no-rate-limits.json` | synthetic - from docs, derived (`rate_limits` deleted from `statusline-full.json`) | same page; API-key users and the time before the first API response | 2026-12-15 |
| `hook-userpromptsubmit.json` | synthetic - from docs | https://code.claude.com/docs/en/hooks ("UserPromptSubmit input", "Common input fields") | 2026-12-15 |
| `opencode-events.json` | synthetic - from pinned type definitions | `@opencode/plugin@2.5.1` and its `@opencode/schema@2.5.1` `.d.ts` files, read from a scratch install; field names type-checked with `tsc` | 2026-12-15 |

Notes:
- `resets_at` is epoch seconds (not ms). `used_percentage` is a number from 0 to 100.
- `model` is an object `{id, display_name}`, not a string.
- `opencode-events.json` keys other than `_comment`/`pinned` are one example per shape; the
  `costBearingAssistantMessage` mirrors the stored assistant session message, the
  `costBearingEvent` mirrors the live `session.step.ended` event.
- `opencode-events.json` also has `usageRecordedEvent` (shape of `session.usage.recorded`, Task 8) and `usageUpdatedEvent` (`session.usage.updated`, used only to prove it is NOT summed). Field names are from the pinned `.d.ts`; ids and values are invented.
