/**
 * notifications.js — iOS-friendly Web Speech API voice cues, Web Audio API
 * synthesized chimes, and visual transition alert hooks.
 *
 * iOS / Bluefy WKWebView Note:
 * Call `unlockAudio()` synchronously inside the user's "Start Workout" tap handler
 * so both Web Audio and SpeechSynthesis are permitted for subsequent timer callbacks.
 */

export class NotificationManager {
  constructor(initialSettings = {}) {
    this._voiceEnabled = initialSettings.voiceEnabled ?? true;
    this._chimeEnabled = initialSettings.chimeEnabled ?? true;
    this._warning10sEnabled = initialSettings.warning10sEnabled ?? true;
    this._audioCtx = null;
    this._visualListeners = new Set();
  }

  updateSettings(settings = {}) {
    if (settings.voiceEnabled !== undefined) this._voiceEnabled = Boolean(settings.voiceEnabled);
    if (settings.chimeEnabled !== undefined) this._chimeEnabled = Boolean(settings.chimeEnabled);
    if (settings.warning10sEnabled !== undefined) {
      this._warning10sEnabled = Boolean(settings.warning10sEnabled);
    }
  }

  getSettings() {
    return {
      voiceEnabled: this._voiceEnabled,
      chimeEnabled: this._chimeEnabled,
      warning10sEnabled: this._warning10sEnabled,
    };
  }

  onVisualCue(callback) {
    this._visualListeners.add(callback);
    return () => this._visualListeners.delete(callback);
  }

  /**
   * Unlocks Web Audio and primes SpeechSynthesis inside a user gesture handler.
   */
  unlockAudio() {
    // 1. Unlock Web Audio API
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        if (!this._audioCtx) {
          this._audioCtx = new AudioCtx();
        }
        if (this._audioCtx.state === 'suspended') {
          this._audioCtx.resume().catch(() => {});
        }
        // Play a 1-sample silent buffer to satisfy strict iOS WKWebView audio unlock.
        const buffer = this._audioCtx.createBuffer(1, 1, 22050);
        const src = this._audioCtx.createBufferSource();
        src.buffer = buffer;
        src.connect(this._audioCtx.destination);
        src.start(0);
      }
    } catch {
      // Gracefully ignore in environments without audio hardware.
    }

    // 2. Prime SpeechSynthesis voice list on iOS
    try {
      if ('speechSynthesis' in window) {
        window.speechSynthesis.getVoices();
      }
    } catch {
      // Ignore if SpeechSynthesis is blocked.
    }
  }

  playChime(kind = 'transition') {
    if (!this._chimeEnabled) return;

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this._audioCtx) {
        this._audioCtx = new AudioCtx();
      }
      if (this._audioCtx.state === 'suspended') {
        this._audioCtx.resume().catch(() => {});
      }

      const now = this._audioCtx.currentTime;

      const patterns = {
        transition: [
          { freq: 659.25, start: 0, dur: 0.14, gain: 0.16, type: 'sine' },
          { freq: 880.0, start: 0.14, dur: 0.22, gain: 0.18, type: 'sine' },
        ],
        stride: [
          { freq: 783.99, start: 0, dur: 0.1, gain: 0.18, type: 'triangle' },
          { freq: 987.77, start: 0.11, dur: 0.1, gain: 0.18, type: 'triangle' },
          { freq: 1174.66, start: 0.22, dur: 0.2, gain: 0.2, type: 'triangle' },
        ],
        warning: [
          { freq: 523.25, start: 0, dur: 0.09, gain: 0.12, type: 'sine' },
          { freq: 523.25, start: 0.13, dur: 0.09, gain: 0.12, type: 'sine' },
        ],
        complete: [
          { freq: 523.25, start: 0, dur: 0.14, gain: 0.16, type: 'sine' },
          { freq: 659.25, start: 0.14, dur: 0.14, gain: 0.16, type: 'sine' },
          { freq: 783.99, start: 0.28, dur: 0.14, gain: 0.16, type: 'sine' },
          { freq: 1046.5, start: 0.42, dur: 0.34, gain: 0.18, type: 'sine' },
        ],
      };

      const notes = patterns[kind] || patterns.transition;
      for (const n of notes) {
        const osc = this._audioCtx.createOscillator();
        const gainNode = this._audioCtx.createGain();
        osc.type = n.type;
        osc.frequency.setValueAtTime(n.freq, now + n.start);

        gainNode.gain.setValueAtTime(0.0001, now + n.start);
        gainNode.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.015);
        gainNode.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);

        osc.connect(gainNode);
        gainNode.connect(this._audioCtx.destination);
        osc.start(now + n.start);
        osc.stop(now + n.start + n.dur + 0.02);
      }
    } catch {
      // Ignore Web Audio failures on unsupported/muted platforms.
    }
  }

  speak(text) {
    if (!this._voiceEnabled || !text) return;
    try {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
      const synth = window.speechSynthesis;
      if (synth.speaking) {
        synth.cancel();
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'en-US';
      utterance.rate = 1.02;
      utterance.pitch = 1.0;
      utterance.volume = 1.0;
      synth.speak(utterance);
    } catch {
      // Ignore SpeechSynthesis errors in restricted environments.
    }
  }

  announcePhaseStart(phase, { isWorkoutStart = false } = {}) {
    if (!phase) return;
    const labelLower = (phase.label || '').toLowerCase();
    const isHighIntensity =
      labelLower.includes('stride') ||
      labelLower.includes('sprint') ||
      labelLower.includes('tempo');

    this.playChime(isHighIntensity ? 'stride' : 'transition');

    let speech = `Starting ${phase.label}`;
    if (phase.targetHrMin && phase.targetHrMax) {
      speech += `. Target heart rate ${phase.targetHrMin} to ${phase.targetHrMax}`;
    }
    this.speak(speech);

    this._emitVisualCue({
      type: 'phaseStart',
      title: isWorkoutStart ? `START: ${phase.label}` : `NEXT PHASE: ${phase.label}`,
      color: phase.color || '#0284c7',
    });
  }

  announceWarning(secondsRemaining, nextPhase) {
    if (!this._warning10sEnabled) return;
    this.playChime('warning');

    const msg = nextPhase
      ? `${secondsRemaining} seconds to ${nextPhase.label}`
      : `${secondsRemaining} seconds remaining`;
    this.speak(msg);

    this._emitVisualCue({
      type: 'warning',
      title: nextPhase ? `${secondsRemaining}s → ${nextPhase.label}` : `${secondsRemaining}s LEFT`,
      color: nextPhase?.color || '#d97706',
    });
  }

  announceComplete() {
    this.playChime('complete');
    this.speak('Workout complete. Great job.');
    this._emitVisualCue({
      type: 'complete',
      title: 'WORKOUT COMPLETE!',
      color: '#059669',
    });
  }

  testCue() {
    this.unlockAudio();
    this.playChime('transition');
    this.speak('Audio alerts ready. Starting Zone 2 Easy.');
    this._emitVisualCue({
      type: 'phaseStart',
      title: 'AUDIO READY',
      color: '#059669',
    });
  }

  _emitVisualCue(payload) {
    for (const cb of this._visualListeners) {
      try {
        cb(payload);
      } catch {
        // Keep other listeners isolated.
      }
    }
  }
}
