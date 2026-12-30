//! Cross-deck audio-to-audio accompaniment coordinator for MRT3 (`docs/spike-mrt3.md`).
//!
//! An MRT3 live deck (`mrt3_base`) operates in two modes:
//! - **Live cross-deck follow**: when `a2a.follow` is enabled and the opposite
//!   deck is audible (playing a loaded track, a realtime stream, or a loop/pad),
//!   the coordinator taps the opposite deck's pre-EQ/pre-FX channel-head audio
//!   in [`lsdj_engine::Engine`], streams 40 ms (`1 920`-frame) chunks to the
//!   follower deck's Python sidecar via [`crate::sidecar::FRAME_AUDIO_IN`], and
//!   aligns the returned [`crate::sidecar::FRAME_A2A_PCM`] frames in phase via
//!   the engine's 8-step (`320 ms` = `15 360`-frame) causal anticipation
//!   countdown.
//! - **Standalone fallback**: when `a2a.follow` is off or the opposite deck goes
//!   silent, the coordinator disengages the tap and returns a still-playing MRT3
//!   worker to masked-input generation (`input_audio=None`) without dropping its
//!   autoregressive KV cache.
//!
//! The **live input** (a microphone or line-in) rides the same tap: while it is
//! open the engine sums it in beside the opposite deck, so a following MRT3 deck
//! accompanies the musician — whether or not the opposite deck is playing — and
//! leads its tap by the input's latency so the reply lands on their beat
//! ([`lsdj_engine::Engine::start_a2a_follow`]).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Manager};

use lsdj_engine::host::{A2aTapConsumer, A2aTapRead, Host};
use lsdj_engine::{A2A_STEP_FRAMES, CHANNELS, DECK_COUNT};

use crate::models;
use crate::sidecar::Sidecars;
use crate::store::{DeckSnap, InterfaceState, InterfaceStore, PlayModeSnap};

/// Poll interval for the coordinator loop: store mutations wake it immediately
/// via `InterfaceStore::watch`; the timeout catches engine-only transitions that
/// do not touch the store immediately (e.g. a non-looping track reaching EOF).
const COORDINATOR_POLL: Duration = Duration::from_millis(40);

/// How long a changed lead must hold before a live follower is re-armed for it:
/// re-arming flushes the follower and counts down afresh, so a latency slider
/// mid-drag must not do it per tick.
const LEAD_SETTLE: Duration = Duration::from_millis(250);

/// Park interval for a live tap-forwarder thread while waiting for the next
/// 40 ms (`1 920`-frame) chunk to accumulate in the engine's tap ring.
const TAP_POLL: Duration = Duration::from_millis(4);

/// Minimal per-deck facts [`plan_a2a_active`] needs to decide which deck(s)
/// should run live cross-deck accompaniment. Kept pure so every transition and
/// feedback-prevention rule is unit-tested without an `AppHandle` or engine.
#[derive(Debug, Clone, Copy)]
pub struct DeckFollowInput<'a> {
    pub model: Option<&'a str>,
    pub mode: PlayModeSnap,
    pub realtime_playing: bool,
    pub track_playing: bool,
    pub loop_playing: bool,
    pub switching_model: bool,
    pub worker_died: bool,
    pub follow: bool,
}

impl<'a> DeckFollowInput<'a> {
    /// Whether this deck is currently producing source audio that an opposite
    /// MRT3 deck can accompany.
    fn is_audible_source(self) -> bool {
        if self.loop_playing {
            return true;
        }
        match self.mode {
            PlayModeSnap::Realtime => {
                self.realtime_playing && !self.switching_model && !self.worker_died
            }
            PlayModeSnap::Playback => self.track_playing,
        }
    }

    /// Whether this deck is eligible to act as an MRT3 live follower (ignoring
    /// the opposite deck).
    fn can_follow(self) -> bool {
        self.follow
            && self.mode == PlayModeSnap::Realtime
            && self.realtime_playing
            && !self.switching_model
            && !self.worker_died
            && self.model.is_some_and(models::is_a2a_model)
    }
}

/// Compute which decks (`[deck_a, deck_b]`) should actively run live A2A
/// accompaniment, given each deck's current state, which deck (if any) is
/// already actively following (`current_active`), and whether the live input is
/// open (`input_live`) — a source of its own, so a deck can follow it while the
/// opposite deck is silent.
///
/// Circular feedback guard: Deck A and Deck B must never simultaneously tap each
/// other. If one deck is already actively following, it keeps priority while the
/// opposite deck stays standalone (making it a clean audible source!); if both
/// become eligible on the exact same tick from idle, Deck B (`1`) follows Deck A
/// (`0`) so Deck A establishes the groove and Deck B accompanies it.
pub fn plan_a2a_active(
    decks: [DeckFollowInput<'_>; DECK_COUNT],
    current_active: [bool; DECK_COUNT],
    input_live: bool,
) -> [bool; DECK_COUNT] {
    let mut wants = [false; DECK_COUNT];
    for d in 0..DECK_COUNT {
        let other = 1 - d;
        wants[d] =
            decks[d].can_follow() && (input_live || decks[other].is_audible_source());
    }
    if wants[0] && wants[1] {
        if current_active[0] && !current_active[1] {
            return [true, false];
        }
        if current_active[1] && !current_active[0] {
            return [false, true];
        }
        // Deterministic tie-break: Deck A leads standalone, Deck B accompanies.
        return [false, true];
    }
    wants
}

struct ActiveTap {
    stop: Arc<AtomicBool>,
    join: JoinHandle<()>,
}

impl ActiveTap {
    fn stop_and_join(self) {
        self.stop.store(true, Ordering::Release);
        let _ = self.join.join();
    }
}

/// Tauri-managed coordinator supervising cross-deck A2A taps for all decks.
pub struct A2aCoordinator {
    stop: Arc<AtomicBool>,
    wake: mpsc::Sender<()>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl A2aCoordinator {
    pub fn start(app: AppHandle, store: &InterfaceStore) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let (wake, inbox) = mpsc::channel::<()>();
        {
            let wake_watcher = wake.clone();
            store.watch(move |_state| {
                let _ = wake_watcher.send(());
            });
        }
        let stop_for_worker = stop.clone();
        let worker = thread::Builder::new()
            .name("lsdj-a2a-coordinator".into())
            .spawn(move || run_coordinator(app, inbox, stop_for_worker))
            .expect("failed to spawn lsdj a2a coordinator thread");
        A2aCoordinator {
            stop,
            wake,
            worker: Mutex::new(Some(worker)),
        }
    }

    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::Release);
        let _ = self.wake.send(());
        if let Some(handle) = self.worker.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = handle.join();
        }
    }
}

impl Drop for A2aCoordinator {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn deck_input<'a>(deck: &'a DeckSnap, host: &Host, idx: usize) -> DeckFollowInput<'a> {
    let track_playing = host.track_status(idx).is_some_and(|t| t.playing);
    let loop_playing = host.loop_slots(idx).iter().any(|slot| slot.playing);
    DeckFollowInput {
        model: deck.model.as_deref(),
        mode: deck.mode,
        realtime_playing: deck.playing,
        track_playing,
        loop_playing,
        switching_model: deck.switching_model,
        worker_died: deck.worker_died,
        follow: deck.a2a.follow,
    }
}

fn next_nonzero_epoch(counter: &mut u32) -> u32 {
    *counter = counter.wrapping_add(1);
    if *counter == 0 {
        *counter = 1;
    }
    *counter
}

fn spawn_tap_forwarder(
    app: AppHandle,
    deck: usize,
    epoch: u32,
    mut rx: A2aTapConsumer,
) -> ActiveTap {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_for_thread = stop.clone();
    let join = thread::Builder::new()
        .name(format!("lsdj-a2a-tap-{deck}"))
        .spawn(move || {
            let step_samples = A2A_STEP_FRAMES * CHANNELS as usize;
            let mut samples = vec![0.0f32; step_samples];
            let mut pcm_bytes = vec![0u8; step_samples * 4];
            while !stop_for_thread.load(Ordering::Acquire) {
                match rx.try_read_exact(&mut samples) {
                    A2aTapRead::Filled => {
                        for (i, &sample) in samples.iter().enumerate() {
                            pcm_bytes[i * 4..(i + 1) * 4].copy_from_slice(&sample.to_le_bytes());
                        }
                        if let Some(sidecars) = app.try_state::<Sidecars>() {
                            let _ = sidecars.send_audio_in(deck, epoch, &pcm_bytes);
                        }
                    }
                    A2aTapRead::Pending => thread::sleep(TAP_POLL),
                    A2aTapRead::Closed => break,
                }
            }
        })
        .expect("failed to spawn lsdj a2a tap thread");
    ActiveTap { stop, join }
}

fn engage_follow(
    app: &AppHandle,
    host: &Host,
    sidecars: &Sidecars,
    store: &InterfaceStore,
    deck: usize,
    epoch: u32,
    lead_frames: usize,
) -> Option<ActiveTap> {
    // 1. Fence the sidecar reader onto `epoch` FIRST so any in-flight standalone
    //    `FRAME_PCM` chunk is dropped before the engine flushes the ring and
    //    arms the 320 ms anticipation countdown.
    sidecars.set_a2a_epoch(deck, epoch);
    sidecars.send(
        deck,
        &json!({
            "type": "set_a2a_active",
            "active": true,
            "epoch": epoch,
        })
        .to_string(),
    );
    let (tap_tx, tap_rx) = host.new_a2a_tap();
    if !host.start_a2a_follow(deck, tap_tx, lead_frames) {
        sidecars.set_a2a_epoch(deck, 0);
        sidecars.send(
            deck,
            &json!({
                "type": "set_a2a_active",
                "active": false,
            })
            .to_string(),
        );
        return None;
    }
    let tap = spawn_tap_forwarder(app.clone(), deck, epoch, tap_rx);
    store.set_deck_a2a_following_live(deck, true);
    Some(tap)
}

fn disengage_follow(
    host: &Host,
    sidecars: &Sidecars,
    store: &InterfaceStore,
    state: &InterfaceState,
    deck: usize,
    tap: Option<ActiveTap>,
) {
    if let Some(tap) = tap {
        tap.stop_and_join();
    }
    host.stop_a2a_follow(deck);
    sidecars.set_a2a_epoch(deck, 0);
    // If the MRT3 deck itself is still playing in Realtime mode (e.g. the user
    // toggled Follow off or the opposite deck paused), fall back seamlessly to
    // standalone masked-input generation without resetting its KV state.
    if let Some(d) = state.decks.get(deck) {
        if d.mode == PlayModeSnap::Realtime
            && d.playing
            && !d.switching_model
            && !d.worker_died
            && d.model.as_deref().is_some_and(models::is_a2a_model)
        {
            sidecars.send(
                deck,
                &json!({
                    "type": "set_a2a_active",
                    "active": false,
                })
                .to_string(),
            );
        }
    }
    store.set_deck_a2a_following_live(deck, false);
}

fn run_coordinator(app: AppHandle, inbox: mpsc::Receiver<()>, stop: Arc<AtomicBool>) {
    let mut taps: [Option<ActiveTap>; DECK_COUNT] = std::array::from_fn(|_| None);
    let mut active = [false; DECK_COUNT];
    // The lead each active follower was armed with, and the lead the input
    // currently asks for (with when it last changed, for `LEAD_SETTLE`).
    let mut armed_leads = [0usize; DECK_COUNT];
    let mut wanted_lead = 0usize;
    let mut wanted_since = Instant::now();
    let mut epoch_counter: u32 = 0;

    while !stop.load(Ordering::Acquire) {
        let _ = inbox.recv_timeout(COORDINATOR_POLL);
        while inbox.try_recv().is_ok() {}
        if stop.load(Ordering::Acquire) {
            break;
        }
        let (Some(store), Some(host), Some(sidecars)) = (
            app.try_state::<InterfaceStore>(),
            app.try_state::<Host>(),
            app.try_state::<Sidecars>(),
        ) else {
            continue;
        };
        let state = store.snapshot();
        if state.decks.len() < DECK_COUNT {
            continue;
        }
        let inputs = [
            deck_input(&state.decks[0], &host, 0),
            deck_input(&state.decks[1], &host, 1),
        ];
        let target = plan_a2a_active(inputs, active, !state.input.device.is_empty());
        let lead_frames = state.input.lead_frames();
        if lead_frames != wanted_lead {
            wanted_lead = lead_frames;
            wanted_since = Instant::now();
        }
        let lead_settled = wanted_since.elapsed() >= LEAD_SETTLE;

        // Disengage first so a direction hand-off (`[true, false]` → `[false, true]`)
        // cleanly tears down the outgoing tap before engaging the opposite one.
        // A follower armed with a stale lead is torn down too, and re-engaged
        // below with the settled one.
        for deck in 0..DECK_COUNT {
            let stale_lead = lead_settled && armed_leads[deck] != wanted_lead;
            if active[deck] && (!target[deck] || stale_lead) {
                disengage_follow(&host, &sidecars, &store, &state, deck, taps[deck].take());
                active[deck] = false;
            }
        }
        for deck in 0..DECK_COUNT {
            if !active[deck] && target[deck] {
                let epoch = next_nonzero_epoch(&mut epoch_counter);
                if let Some(tap) =
                    engage_follow(&app, &host, &sidecars, &store, deck, epoch, wanted_lead)
                {
                    taps[deck] = Some(tap);
                    active[deck] = true;
                    armed_leads[deck] = wanted_lead;
                }
            }
        }
    }

    for tap in &mut taps {
        if let Some(active_tap) = tap.take() {
            active_tap.stop_and_join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn idle_deck<'a>(model: Option<&'a str>) -> DeckFollowInput<'a> {
        DeckFollowInput {
            model,
            mode: PlayModeSnap::Realtime,
            realtime_playing: false,
            track_playing: false,
            loop_playing: false,
            switching_model: false,
            worker_died: false,
            follow: true,
        }
    }

    #[test]
    fn engages_only_when_mrt3_follower_plays_and_opposite_deck_is_audible() {
        let mut a = idle_deck(Some("mrt2_small"));
        let mut b = idle_deck(Some("mrt3_base"));
        b.realtime_playing = true;

        // Opposite deck silent → MRT3 runs standalone (`[false, false]`).
        assert_eq!(plan_a2a_active([a, b], [false, false], false), [false, false]);

        // Opposite deck starts playing a loaded track → Deck B follows live.
        a.mode = PlayModeSnap::Playback;
        a.track_playing = true;
        assert_eq!(plan_a2a_active([a, b], [false, false], false), [false, true]);

        // Turning `follow` off on Deck B drops back to standalone.
        b.follow = false;
        assert_eq!(plan_a2a_active([a, b], [false, true], false), [false, false]);

        // An MRT2 deck never engages A2A follow even if `follow` is true.
        b.follow = true;
        b.model = Some("mrt2_base");
        assert_eq!(plan_a2a_active([a, b], [false, false], false), [false, false]);
    }

    #[test]
    fn opposite_realtime_or_loop_pad_drives_follow_and_reload_disengages() {
        let mut a = idle_deck(Some("mrt2_small"));
        let mut b = idle_deck(Some("mrt3_base"));
        b.realtime_playing = true;

        // A playing freeze/sample loop pad on Deck A counts as audible even if
        // Deck A's live transport is stopped.
        a.loop_playing = true;
        assert_eq!(plan_a2a_active([a, b], [false, false], false), [false, true]);

        // Switching models or crashing on the follower disengages immediately.
        b.switching_model = true;
        assert_eq!(plan_a2a_active([a, b], [false, true], false), [false, false]);
    }

    #[test]
    fn dual_mrt3_decks_never_follow_each_other_in_a_feedback_loop() {
        let mut a = idle_deck(Some("mrt3_base"));
        let mut b = idle_deck(Some("mrt3_base"));
        a.realtime_playing = true;
        b.realtime_playing = true;

        // Simultaneous start: Deck A leads standalone, Deck B accompanies.
        assert_eq!(plan_a2a_active([a, b], [false, false], false), [false, true]);

        // If Deck A was already the active follower when Deck B started, Deck A
        // keeps following rather than flipping unexpectedly mid-phrase.
        assert_eq!(plan_a2a_active([a, b], [true, false], false), [true, false]);
    }

    #[test]
    fn live_input_drives_follow_while_the_opposite_deck_is_silent() {
        let a = idle_deck(Some("mrt2_small"));
        let mut b = idle_deck(Some("mrt3_base"));
        b.realtime_playing = true;

        // Nothing to hear on Deck A: standalone until the input opens.
        assert_eq!(plan_a2a_active([a, b], [false, false], false), [false, false]);
        assert_eq!(plan_a2a_active([a, b], [false, false], true), [false, true]);

        // The input never overrides the deck's own Follow switch.
        b.follow = false;
        assert_eq!(plan_a2a_active([a, b], [false, true], true), [false, false]);

        // Two MRT3 decks still never tap each other: one accompanies, one leads.
        let mut a = idle_deck(Some("mrt3_base"));
        a.realtime_playing = true;
        b.follow = true;
        assert_eq!(plan_a2a_active([a, b], [false, false], true), [false, true]);
    }
}
