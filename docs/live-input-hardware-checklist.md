# Live input (microphone / line-in): hardware checklist

The live input lets a musician play into LSDJ. The **Input** button in the top
bar (the same controls are under **Settings → Live input**) picks a capture
device; an MRT3 (`mrt3_base`) deck with **Follow** on then accompanies it,
alongside whatever the opposite deck plays. **Monitor in master** also sums the
input into the master (and so into recordings).

The path: the cpal capture callback (`device::open_input_stream`) pushes a mono
sum of the device's first two channels into a ring; the engine pops it one frame
per rendered frame (`engine/src/input.rs`), applies the gain, adds it to every
A2A tap, and — when monitored — to the master ahead of the limiter. The follower
leads its tap by **Latency compensation** so its reply lands on the musician's
beat (`docs/spike-mrt3.md`, "Live input alignment").

The unit tests cover the ring cushion, the tap sum and deck delay, the shortened
countdown, the monitor sum, the follow plan, and the settings round trip. **This
checklist is what tests can't reach**: a real device opening, the macOS
permission prompt, what it sounds like, and whether the accompaniment actually
lands on the beat. Tick a box only after hearing or seeing it on real hardware.

## Setup

- [ ] `just tauri-dev`, app open, `mrt3_base` installed and selected for deck B
      (Settings → Deck realtime models).
- [ ] An audio interface (or the built-in microphone) with an instrument or
      mic, and headphones on the main output — speakers plus an open microphone
      will feed back once Monitor is on.

## Opening the input

- [ ] The top bar's **Input** button opens a panel listing the capture devices
      under **Off**; Settings → **Live input** shows the same controls.
- [ ] Picking a device for the first time raises the macOS microphone prompt
      (attributed to the terminal under `just tauri-dev`, to LSDJ in a built
      app). After **Allow**, the **Input level** bar moves with the signal.
- [ ] The button's LED is dark with the input off, dim green with a device
      open, and bright green while sound arrives — readable with the panel
      closed.
- [ ] After **Don't Allow**, the bar stays at "No signal", a note about muting
      and microphone access appears after about three seconds, and nothing
      crashes.
- [ ] Sitting silent with a working input (hands off the strings, a quiet
      room) does **not** raise that note.
- [ ] A device that cannot run at 48 kHz (e.g. a Bluetooth headset microphone)
      is absent from the list, or refused with an error under the picker, and
      the previous input keeps running.
- [ ] **Gain** moves the level bar; the bar turns amber near −6 dB. A hit past
      0 dB turns the bar and the top-bar LED red and reads **Clipping** for
      about two seconds, long enough to catch at a glance.
- [ ] The ↺ beside **Gain** and **Latency compensation** puts each back to its
      default (0 dB, 120 ms).
- [ ] A guitar or microphone on **input 2** of a two-input interface is heard
      centred, not hard right (the two channels are summed to mono).
- [ ] Picking **Off** stops the bar and hides the controls.
- [ ] Quit and relaunch: the device, gain, and latency come back; **Monitor is
      off** again.
- [ ] Relaunch with the interface unplugged: the app boots with the input
      **Off**, no error dialog.

## Monitor

- [ ] **Monitor in master** on: the input is audible in the master, roughly a
      tenth of a second late; the master meter and limiter react to it. The
      top-bar button turns amber and reads **Input → Master**.
- [ ] Monitor on, **Record** a take, play it back: the input is in the take.
- [ ] Monitor off: the input is gone from the master while the level bar keeps
      moving.

## Jamming with an MRT3 deck

- [ ] With the input open, the first line of the Input panel names the next
      step and follows along: load an MRT3 model → turn on Follow → start the
      deck → **Deck B is accompanying you.**
- [ ] Deck A stopped, deck B (`mrt3_base`) playing with **Follow** on and the
      input open: deck B's performance door labels the switch **Follow live
      input + deck A** and reads **Accompanying the live input**.
- [ ] Play a steady rhythm: within a few seconds deck B's accompaniment tracks
      the tempo and harmony of what is played.
- [ ] **Latency compensation**, by ear against a steady pulse: at the right
      value deck B's hits land with the player's; lower values put deck B
      behind the beat, higher ones ahead. Note the value that works for this
      interface here: `____ ms`.
- [ ] Moving the latency slider re-syncs deck B once on release (a short gap),
      not continuously during the drag.
- [ ] Start a track on deck A while jamming: deck B stays in time with **both**
      the track and the player.
- [ ] Turn **Follow** off on deck B: it returns to standalone without a
      restart. Turn the input **Off** with deck A silent: the same.
- [ ] Ten minutes with the input and output on **different** devices: note any
      clicks on the monitored input (the two clocks drift; a rare click is the
      known limit, a steady crackle is a bug).
- [ ] Buffer health stays clean (no new underruns) with the input open.

## Built app

- [ ] In a `just tauri-build` app the microphone prompt names **LSDJ** with the
      usage text from `src-tauri/Info.plist`, and capture works after Allow
      (the hardened runtime needs the `audio-input` entitlement).
