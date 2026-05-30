# AI Vim Golf Arena Tasklist

Model competition platform for VimGolf challenges with a custom Vim simulator, streaming replays, caching, and leaderboard.

## P0 - Competition Correctness
- [ ] Run `npm run test` and `npm run lint`.
- [ ] Validate simulator behavior for registers, macros, visual mode, undo, text objects, and ex commands against real Vim cases.
- [ ] Test streaming with at least three providers and cached fallback mode.
- [ ] Add anti-cheat/evaluation notes: models must only output keystrokes, no direct buffer edits.

## P1 - Idea Backlog Fit
- [ ] Use this for "VS Code extension that says simpler way to do that with Vim" and "better opencode vim mode" research.
- [ ] Export winning solutions as Vim lessons.

## P2 - OSS
- [ ] Publish simulator internals as a reusable package only after coverage is high.
