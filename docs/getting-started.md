# Jarvis

Jarvis is a voice assistant for the POM panel. Say its wake word on any
screen; it listens to what you say next, sends it to the Chat or to the
Harness, and answers aloud.

## What it needs

:::steps
1. **A speech to text model.** Deploy a Whisper model from **Deploy** >
   **Audio model** (the Whisper plugin serves it).
2. **A secure page.** The browser gives the microphone only on HTTPS or on
   `localhost`.
3. **A POM with the plugin host SDK 12.** An older POM shows a notice on
   this screen instead of the settings.
:::

## Talking to it

With the settings saved, a small microphone mark sits in the lower right
corner of every screen. Say the wake word ("Jarvis", or the one you chose)
and then the command, in one go or after a short pause. A card rises with
waves that follow your voice; when you stop speaking it thinks, and then it
speaks the answer while the waves follow its voice. Click the card or press
**Esc** to stop it. Click the microphone mark to pause or resume listening
in this browser.

Only one tab listens at a time: the one you used last. Audio is transcribed
on the network's Whisper model and never kept.

## Settings

- **Wake words** and **Your voice**: say the word three times and Jarvis
  remembers how Whisper spells it for your voice, which helps with names
  Whisper writes differently.
- **Where a command goes**: the **Chat** (the answer is spoken, and the
  conversation stays in the Chat history as "jarvis: voice"), the **Harness**
  (each command starts an agent with it as the task), another plugin's event
  (`jarvis.command`) or one of its tools.
- **Voice**: a voice of the network (Kokoro or Piper, served by the Text to
  Speech plugin on any machine) or one of this browser's, and the speed. A
  network voice sounds the same everywhere; when the network cannot speak
  the browser's voice says the reply instead.

## For plugin authors

Any plugin of the machine can make Jarvis speak: send it a message of type
`jarvis.say` with `{"text": "..."}` through the node's `host_api`
(`POST /message`). A plugin chosen as the target receives each command as
`jarvis.command {text, wake_word, language, at}`.
