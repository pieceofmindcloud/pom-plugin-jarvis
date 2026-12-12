# Jarvis

The POM's voice assistant (`plugin_code: jarvis`): say the wake word on any
screen of the panel, it listens, sends the command to the Chat or to the
Harness and answers aloud. A native `cdylib` loaded by `pom-plugin-host`, with
its menu, screens and i18n embedded in the binary. Design:
`docs/superpowers/specs/2026-12-07-voice-assistant-design.md` in the POM
repository.

The browser does the listening, thinking and speaking, in the one tab that
leads (`voice.leader`). On host SDK 14 it draws a microphone switch in the
top bar (`shell.toolbar`) and a small badge beside the dock while awake
(`shell.dock`); on an older POM it draws the corner mark and a card over every
screen (`shell.overlay`). The three slots share one assistant
(`ui/src/screens/engine.ts`). It talks as a conversation: after a reply it
keeps listening without the wake word (`follow_up_s`), it hears a new command
while it speaks (ending the sentence under way, then answering the new one),
and it asks the model to end with the spoken version between `[voice]` and
`[/voice]` (`say.voiceTag`, after `brief` or the operator's `instructions`):
the Chat keeps the whole answer and Jarvis says only that part (`voicePart`,
the whole reply when it has none). Before each tool call the model announces
the step in a `[voice]` part too. Jarvis says the spoken text sentence by
sentence while it is written (`chat.send` `onProgress`, `voiceSoFar`: a
finished sentence of an open part is said before the part closes; the tags
are never said), and the Chat draws those parts as a Voice chip, not text. Jarvis keeps a history of what it said and when (two minutes): a sentence
that says again what it said in that time is skipped (`isRepeat`), and the
latest eight go with each command (`say.recent`, with how many seconds ago)
so the model does not repeat them; an empty `[voice]` part says nothing. In
a conversation, speech must last 150 ms to
start a command and 400 ms to be transcribed, and the phrases Whisper writes
for silence ("Tchau.", "Obrigado.") are no command without the wake word
(`isHallucination`). It transcribes
through the network's Whisper model (`audio.transcribe`) and sends the command
to the POM Chat itself (host SDK 14 `chat.send`, which resolves with the
reply): the open conversation, with its model, its plugin tools (the model
opens the Harness to start an agent) and its events; `chat.onReply` brings
the Chat's later answers to that conversation's events (an agent finished),
which it speaks too. An older POM is asked without the Chat screen and
without tools (`chat.ask`). It speaks with a voice of the network (`pom-plugin-tts`, Kokoro
or Piper, host SDK 13 `speech.speak`) or, without one, the browser's
`speechSynthesis`. The library keeps the settings and delivers a
command to another plugin through the node's `host_api`.

An opt-in experimental full-duplex mode is available on POM host SDK 16+: the
wake word still starts the call, then the browser sends rolling-window audio
transcripts to POM's model-agnostic LLM turn API at a configurable fixed
interval (0.6 s by default). It uses whichever model POM is serving at that
moment, regardless of engine. Local agreement commits only words stable across
adjacent windows; each tick is appended to a separate turn history, never the
POM Chat. A whole sentence, once the person pauses for the command silence,
is a command as after the wake word: it goes to the routines or the target
(the Chat), and the call adds nothing while that answer is pending or spoken.
The `<no voice>` marker is never shown. The serving engine must support LLM turns. The model may reply with
up to three new words or `<listen>`; a listen response cuts off queued speech.
The call ends on Esc, a spoken farewell, or 20 seconds with no voice on either
side. The feature is off by default and has interval, listen-probability
threshold and word-budget settings, but no engine or model picker. Missing
models and engines without turn support end the call with a spoken and visible
error; older hosts show why the feature is unavailable.

## Layout

| Path | What it is |
|---|---|
| `src/abi.rs` | C ABI v1 boundary (`create`, `ingest`, `query`, `free_buffer`, `shutdown`) |
| `src/lib.rs` | entry `pom_jarvis_plugin_v1` and the operation dispatch |
| `src/context.rs` | `host.configure`: gateway, workspace root, host API, preferences |
| `src/assistant.rs` | settings (`settings.json`, migrated once from the Whisper plugin's `voice.json`), targets, delivery to the Harness (`harness.start_agent`), an event (`jarvis.command`) or a tool |
| `src/http.rs` | the loopback HTTP client for `host_api` |
| `ui/src/screens/engine.ts` | the assistant of the tab, shared by the slots: settings, leader, pause, the keys, `jarvis.say` |
| `ui/src/screens/hotkeys.ts` | Ctrl+J (listen now) and Esc (stop), watched in the panel and in every frame of the same origin |
| `ui/src/screens/Toolbar.tsx` | `shell.toolbar`: the microphone switch beside the clock |
| `ui/src/screens/DockBadge.tsx` | `shell.dock`: the small badge while it listens, thinks or speaks |
| `ui/src/screens/Overlay.tsx` | `shell.overlay`: the corner mark and card, only on a host older than SDK 14 |
| `ui/src/screens/Orb.tsx` | the home screen's orb: a Three.js plexus sphere inside HUD rings, coloured by the phase and swelling with the voice (its own bundle, `ui/main.js`) |
| `scripts/render-icon.py` | draws `ui/icon.png` from the orb's look (pycairo) |
| `ui/src/screens/MiniOrb.tsx` | the light Canvas 2D orb of the dock badge and the overlay card |
| `ui/src/screens/orbStyle.ts` | the orbs' shared phase colours, sphere points and plexus pairs |
| `ui/src/screens/Main.tsx` | the settings screen (`mainEntry.ts` builds it as `ui/main.js`, so Three.js stays out of the slots' `screens.js`) |
| `ui/src/voice/` | microphone and WAV (`audio.ts`), wake word (`wake.ts`), the loop (`listener.ts`), phases (`assistant.ts`), full-duplex turn loop (`microturn.ts`) and local-agreement transcript (`stream.ts`), speech (`speak.ts`), screen/overlay channel (`channel.ts`) |
| `ui/manifest.json` | `pom-plugin-ui/v1`: menu, routes, screens, i18n, docs, assets |
| `ui/src/host/` | the only code that reads `__POM_HOST__` (SDK helpers, `ready()`) |
| `ui/src/screens/` | one export per screen named in the manifest |
| `i18n/` | catalogs with bare keys; the build prefixes `jarvis.` |
| `release/manifest.json` | release contract: ABI, `feature_set`, preferences schema |
| `scripts/` | UI build, native build, packaging, CI plan, license server upload |
| `tests/contract.rs` | static contract checks of both manifests |
| `ui/src/**/*.test.ts` | the UI logic tests, on Node's runner (`scripts/test-ui.sh`) |

## Build and verify

```bash
scripts/build-ui.sh
scripts/test-ui.sh
POM_UI_REQUIRE_DIST=1 cargo test --locked
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
tests/test_ci_plan.sh
scripts/package.sh --platform linux-x86_64 --version 0.1.0
```

`scripts/package.sh` writes `dist-release/pom-plugin-jarvis-<platform>.<ext>`, its
metadata and `pom-plugin-<platform>.json`, the manifest a GitHub release
attaches so the POM can install it from **Plugins > Add from GitHub**.

## Release

Run the **Publish plugin release** workflow with the platforms and a
`vX.Y.Z` tag per platform. A prerelease stays on GitHub; a stable release is
also uploaded to the license server (`POM_RELEASE_TOKEN`, `POM_RELEASE_API`
secrets), the POM's fallback when GitHub refuses or rate-limits.

## Local development in a POM node

With `POM_DEV_MODE=1` and this repository mounted next to the POM (under
`/opt/pom/dev-plugins`), **Plugins** offers a rebuild that runs the
`development.rebuild` steps of `ui/manifest.json`, then `cargo build`, and
installs the result without a license.
