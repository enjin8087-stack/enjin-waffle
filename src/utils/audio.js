/**
 * Latency-free synthesized Web Audio API sound & tactile haptic alerts.
 * Uses native OscillatorNode, GainNode, and navigator.vibrate - zero disk I/O, zero network lag.
 */
class SoundEngine {
  constructor() {
    this.ctx = null;
    this.enabled = true;
    this.hapticsEnabled = true;
  }

  /**
   * Lazy-init AudioContext on first user gesture to comply with browser autoplay policies.
   */
  initContext() {
    if (!this.ctx && typeof window !== 'undefined') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  /**
   * Trigger native tactile pocket vibration for Android background alerts.
   */
  vibrate(pattern = [250, 100, 250, 100, 400]) {
    if (!this.hapticsEnabled) return;
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate(pattern);
      } catch {}
    }
  }

  /**
   * Silenced incoming order / match cue.
   * Strictly NO sound plays when a payout is received.
   */
  cueForMatch() {
    // Intentionally no-op: Zero sound on payout received.
  }

  /**
   * Crisp harmonic chime and tactile pocket vibration for successful order claim/payout accepted.
   * Plays ONLY when payout is accepted.
   */
  cueForClaimed() {
    this.vibrate([250, 100, 250, 100, 400]);

    if (!this.enabled) return;
    this.initContext();
    if (!this.ctx) return;

    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();

      osc.type = 'sine';
      // Arpeggiated crystal chord: C6 (1046.5Hz) -> E6 (1318.5Hz) -> G6 (1567.98Hz)
      osc.frequency.setValueAtTime(1046.5, now);
      osc.frequency.setValueAtTime(1318.51, now + 0.06);
      osc.frequency.setValueAtTime(1567.98, now + 0.12);

      gain.gain.setValueAtTime(0.25, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);

      osc.connect(gain);
      gain.connect(this.ctx.destination);

      osc.start(now);
      osc.stop(now + 0.25);
    } catch {
      // AudioContext safeguard
    }
  }

  /**
   * General play method for high-priority alerts (e.g. POST_STOP_IN_FLIGHT_WIN).
   */
  play(_type = 'ALERT_REPEAT') {
    this.vibrate([400, 150, 400, 150, 600]);

    if (!this.enabled) return;
    this.initContext();
    if (!this.ctx) return;
    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.setValueAtTime(440, now + 0.1);
      gain.gain.setValueAtTime(0.3, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.35);
    } catch {
      // AudioContext safeguard
    }
  }

  /**
   * Silenced error cue - disabled to prevent annoying clicking sounds during faults or errors.
   */
  cueForError() {
    // Intentionally no-op to eliminate clicking audio noise.
  }
}

export const audio = new SoundEngine();
