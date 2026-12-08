# Project agent memory

- POM plugin `jarvis` (`pom-plugin-jarvis`), the voice assistant, created from the POM `creating-pom-plugins` skill. The contract lives in the POM repository: `docs/subsystems/plugins-ui.md` (the `shell.overlay` slot and host SDK 12: `chat.ask`, `voice.leader`) and `docs/subsystems/enterprise-licensing.md`; the design is `docs/superpowers/specs/2026-12-07-voice-assistant-design.md` there.
- The browser listens, thinks and speaks (`ui/src/voice/assistant.ts` holds the phases off/idle/listening/thinking/speaking/error and is React-free so `scripts/test-ui.sh` tests it on Node); `Overlay.tsx` claims `shell.overlay` and listens only in the leading tab. The library only keeps the settings and delivers to other plugins (`src/assistant.rs`): never move listening or speech into the plugin process. Speech (`ui/src/voice/speak.ts` `say`) uses a network voice (`kokoro:`/`piper:` ids, host SDK 13 `speech.speak`, part by part) and falls back to the browser's `speechSynthesis`.
- Events: a target plugin gets `plugin.message` `jarvis.command`; any plugin makes it speak with `jarvis.say {text}`. The settings screen and the overlay talk over a `BroadcastChannel` (`ui/src/voice/channel.ts`), since a dock window is an iframe.
- `src/abi.rs` is the C ABI v1 boundary (entry `pom_jarvis_plugin_v1` in `src/lib.rs`); keep domain code out of it. `src/lib.rs` dispatches `host.*`, `ui.*`, `rpc.*` and `peer.*` operations; `src/context.rs` reads `host.configure`.
- `query` must answer at once: the node waits 3 s and one slow call blocks every other. Slow work (downloads, child processes, indexing) runs on a thread the plugin owns.
- The plugin host speaks IPC over its own stdin/stdout: any child process gets `Stdio::null()` for stdin and a log file for its output, never the inherited streams.
- Secrets (`gateway.api_key`, `host_api.token`, upstream tokens) never appear in `rpc.*` replies, `host.services`, logs or screens.
- `ui/manifest.json` is the `pom-plugin-ui/v1` screen contract; `release/manifest.json` is the release contract (ABI, feature set, preferences). `ui/src/host/runtime.ts` and `ui/src/host/ready.ts` are the only files that read `__POM_HOST__`. CSS classes use the `pb-` prefix, which `ui/build.mjs` renames to the plugin code.
- `scripts/build-ui.sh` generates the ignored `ui/dist/`; `scripts/package.sh` builds an installable artifact and the per-platform GitHub manifest. The POM local rebuild runs `development.rebuild` with the source read-only (`scripts/dev-ui.sh` writes to `POM_PLUGIN_OUT_DIR`).
- The development machine may have no host Rust toolchain: run cargo inside the `pom-jair-dev` container (`CARGO_HOME=/tmp/cargo-home CARGO_TARGET_DIR=/tmp/jarvis-target`).
- Verify with `scripts/build-ui.sh && scripts/test-ui.sh && POM_UI_REQUIRE_DIST=1 cargo test --locked && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && tests/test_ci_plan.sh`.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project. Do not repeat what the codebase already shows; point to the authoritative file or command instead. Prefer rewriting or pruning existing entries over appending new ones. When updating this file, preserve this bar for all agents and keep entries concise.
