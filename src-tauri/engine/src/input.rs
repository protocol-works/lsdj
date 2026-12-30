//! The live audio input: a microphone or line-in a musician plays into, so an
//! MRT3 deck can accompany them (`docs/spike-mrt3.md`) and, optionally, so they
//! are heard in the master.
//!
//! The capture device's cpal callback ([`crate::device::open_input_stream`]) is
//! the SOLE writer of an `rtrb` ring of interleaved-stereo 48 kHz samples;
//! [`LiveInput`] is the consumer half, owned by the [`crate::Engine`] and
//! drained one frame per rendered frame. The two sides run on different
//! clocks' cadences (the capture callback in device-sized bursts, the render
//! thread in its own blocks), so playout holds a small cushion of buffered audio
//! rather than reading the ring dry.

use rtrb::Consumer;

use crate::CHANNELS;

const SAMPLES_PER_FRAME: usize = CHANNELS as usize;

/// A full ring is this many cushions deep before the oldest audio is dropped.
const OVERFILL_CUSHIONS: usize = 4;

/// Consumer half of the live-input ring plus its playout cushion.
pub(crate) struct LiveInput {
    consumer: Consumer<f32>,
    /// Buffered samples playout waits for before it starts (or restarts after
    /// running dry), so one late capture callback is not an audible gap.
    cushion_samples: usize,
    primed: bool,
}

impl LiveInput {
    pub(crate) fn new(consumer: Consumer<f32>, cushion_frames: usize) -> Self {
        LiveInput {
            consumer,
            cushion_samples: cushion_frames.max(1) * SAMPLES_PER_FRAME,
            primed: false,
        }
    }

    /// RT-side per-block bookkeeping, before the per-frame drain: prime once the
    /// cushion has filled, and bound the latency if the ring has run far ahead.
    /// Wait-free.
    //
    // ponytail: the capture and output devices are separate clocks, so their
    // drift ends in a dropped or re-primed cushion (a click every few minutes
    // at ~50 ppm). One interface for both directions shares a clock and never
    // drifts; adaptive resampling is the upgrade if separate devices matter.
    #[inline]
    pub(crate) fn account_block(&mut self) {
        let filled = self.consumer.slots();
        if !self.primed {
            self.primed = filled >= self.cushion_samples;
            return;
        }
        if filled > OVERFILL_CUSHIONS * self.cushion_samples {
            let excess = (filled - self.cushion_samples) / SAMPLES_PER_FRAME * SAMPLES_PER_FRAME;
            if let Ok(chunk) = self.consumer.read_chunk(excess) {
                chunk.commit(excess);
            }
        }
    }

    /// Pop one stereo frame, or silence while the cushion is filling. Running
    /// dry re-arms the cushion. Wait-free.
    #[inline]
    pub(crate) fn pop_frame(&mut self) -> (f32, f32) {
        if !self.primed {
            return (0.0, 0.0);
        }
        if self.consumer.slots() < SAMPLES_PER_FRAME {
            self.primed = false;
            return (0.0, 0.0);
        }
        let l = self.consumer.pop().unwrap_or(0.0);
        let r = self.consumer.pop().unwrap_or(0.0);
        (l, r)
    }
}

/// A fixed stereo delay line: [`tick`](Self::tick) returns the frame pushed
/// `frames` calls ago (silence until then). Zero frames is a passthrough.
/// Allocated off the RT path; `tick` is an index store.
pub(crate) struct FrameDelay {
    buffer: Vec<(f32, f32)>,
    position: usize,
}

impl FrameDelay {
    pub(crate) fn new(frames: usize) -> Self {
        FrameDelay { buffer: vec![(0.0, 0.0); frames], position: 0 }
    }

    #[inline]
    pub(crate) fn tick(&mut self, frame: (f32, f32)) -> (f32, f32) {
        if self.buffer.is_empty() {
            return frame;
        }
        let delayed = std::mem::replace(&mut self.buffer[self.position], frame);
        self.position = (self.position + 1) % self.buffer.len();
        delayed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtrb::RingBuffer;

    fn push_frames(producer: &mut rtrb::Producer<f32>, frames: usize, value: f32) {
        for _ in 0..frames * SAMPLES_PER_FRAME {
            producer.push(value).expect("ring has room");
        }
    }

    #[test]
    fn playout_waits_for_the_cushion_and_rearms_after_running_dry() {
        let (mut producer, consumer) = RingBuffer::<f32>::new(1_024);
        let mut input = LiveInput::new(consumer, 4);

        push_frames(&mut producer, 3, 0.5);
        input.account_block();
        assert_eq!(input.pop_frame(), (0.0, 0.0), "below the cushion stays silent");

        push_frames(&mut producer, 1, 0.5);
        input.account_block();
        for _ in 0..4 {
            assert_eq!(input.pop_frame(), (0.5, 0.5));
        }
        assert_eq!(input.pop_frame(), (0.0, 0.0), "ran dry");

        push_frames(&mut producer, 2, 0.5);
        input.account_block();
        assert_eq!(input.pop_frame(), (0.0, 0.0), "re-arming: waits for the cushion again");
    }

    #[test]
    fn an_overfull_ring_drops_back_to_the_cushion() {
        let (mut producer, consumer) = RingBuffer::<f32>::new(1_024);
        let mut input = LiveInput::new(consumer, 4);

        push_frames(&mut producer, 4, 0.1);
        input.account_block();
        push_frames(&mut producer, 4 * OVERFILL_CUSHIONS, 0.9);
        input.account_block();

        let mut popped = 0;
        while input.pop_frame() != (0.0, 0.0) {
            popped += 1;
        }
        assert_eq!(popped, 4, "only the newest cushion of audio is kept");
    }

    #[test]
    fn frame_delay_returns_the_frame_from_n_ticks_ago() {
        let mut delay = FrameDelay::new(2);
        assert_eq!(delay.tick((1.0, 1.0)), (0.0, 0.0));
        assert_eq!(delay.tick((2.0, 2.0)), (0.0, 0.0));
        assert_eq!(delay.tick((3.0, 3.0)), (1.0, 1.0));
        assert_eq!(FrameDelay::new(0).tick((4.0, 4.0)), (4.0, 4.0));
    }
}
