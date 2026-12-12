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

With the settings saved, a microphone sits in the top bar, beside the date
and time: coloured while Jarvis listens, struck through while paused. Click
it to pause or resume listening in this browser. Say the wake word
("Jarvis", or the one you chose) and then the command, in one go or after a
short pause. A small badge appears at the right of the dock, with a glowing orb
that follows your voice; it thinks, and then it speaks a short answer. Click the
badge or press **Esc** to stop it.

If it does not hear the wake word, press **Ctrl+J**: it starts listening at
once, as a click on its orb, on any screen of the panel and in its windows,
even with Jarvis running only as a background service. **Esc** stops it the
same way. The keys work in screens served by the panel itself; a plugin page
served from another address does not pass its keys on, so click outside it
first.

On the Jarvis screen you can also click the orb instead of saying the wake
word: it starts listening at once, with no greeting, and if it was thinking or
speaking it stops and listens to you. While you talk, the orb spins much faster
and throws small rays of light.

With spoken replies on, saying just the wake word gets a short greeting.
You can start speaking without waiting for it to finish. If a request takes
more than a moment to answer, Jarvis may say something like “Just a moment.”
It varies both kinds of phrases and skips the waiting phrase for fast replies.
These cues are for standard voice mode, not experimental duplex calls.
In a duplex call, a whole request ("veja as últimas notícias") still reaches
your routines or the Chat once you pause, and the call stays quiet while the
answer comes.

It is a conversation: after it answers you can go on talking without the
wake word, for the seconds set in **Conversation**. You can also speak while
it talks: it ends the sentence it is saying and goes straight to your new
request.

On a POM older than host SDK 14 the microphone is a mark in the lower right
corner and the badge is a card over the screen.

Only one tab listens at a time: the one you used last. Audio is transcribed
on the network's Whisper model and never kept.

## Settings

- **Wake words** and **Your voice**: say the word three times and Jarvis
  remembers how Whisper spells it for your voice, which helps with names
  Whisper writes differently.
- **Jarvis language**: leave blank to follow the panel or enter a language code
  such as `pt-BR` or `en`. Jarvis uses it for transcription, asks the model to
  reply in that language, and uses it for the browser voice when no voice is
  selected. Built-in phrases and the voice preview come in Brazilian
  Portuguese and English; for other languages the built-in text uses English.
  Changing this setting does not change the panel language or translate text
  supplied by another plugin.
- **Where a command goes**: the **Chat** (the command goes to the open
  conversation of the Chat, which can use its plugins: ask it to start an
  agent in the Harness, and it says when the agent finishes; the answer is
  spoken), the **Harness**
  (each command starts an agent with it as the task), another plugin's event
  (`jarvis.command`) or one of its tools.
- **Conversation**: Jarvis says each step as it starts it (opening the
  Harness, asking the agent), then the answer. The Chat keeps the whole answer
  and Jarvis says only its spoken version, which the model writes between `[voice]` and `[/voice]` (one
  or two sentences). Give your own instruction in place of the default one, and how long the
  conversation stays open after a reply (0 asks for the wake word every
  time).
- **Voice**: a voice of the network (Kokoro or Piper, served by the Text to
  Speech plugin on any machine) or one of this browser's, and the speed. A
  network voice sounds the same everywhere; when the network cannot speak
  the browser's voice says the reply instead.

## For plugin authors

Any plugin of the machine can make Jarvis speak: send it a message of type
`jarvis.say` with `{"text": "..."}` through the node's `host_api`
(`POST /message`). A plugin chosen as the target receives each command as
`jarvis.command {text, wake_word, language, at}`.
