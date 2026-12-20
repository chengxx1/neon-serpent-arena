/**
 * Procedural Web Audio synthesizer for Neon Serpent Arena.
 *
 * Strictly subordinate to YouTube Playables host audio state:
 * - When `hostAudioEnabled === false`, ALL audio output is immediately silenced
 *   and suspended. In-game BGM toggles can NEVER override YouTube mute.
 * - Zero external audio files; 100% procedural Web Audio synthesis.
 */

const PENTATONIC_HZ = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5, 1174.66, 1318.51];
const BGM_BASS_HZ = [65.41, 65.41, 77.78, 58.27, 73.42, 73.42, 87.31, 65.41];
const BGM_ARP_HZ = [261.63, 311.13, 392.0, 523.25, 392.0, 311.13, 349.23, 466.16];

export class ArenaAudioSynth {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private bgmGain: GainNode | null = null;

  private hostAudioEnabled = true;
  private bgmEnabled = false;
  private paused = false;

  // Boost thruster continuous loop nodes
  private boostOsc: OscillatorNode | null = null;
  private boostSubOsc: OscillatorNode | null = null;
  private boostGain: GainNode | null = null;
  private boostActive = false;

  // BGM procedural pulse scheduler
  private bgmTimer: number | null = null;
  private bgmStep = 0;

  // Pickup chime throttle & combo memory
  private lastPickupMs = 0;
  private pickupStreak = 0;

  public get isHostAudioEnabled(): boolean {
    return this.hostAudioEnabled;
  }

  public get isBgmEnabled(): boolean {
    return this.bgmEnabled;
  }

  public get isEffectivelyAudible(): boolean {
    return this.hostAudioEnabled && !this.paused;
  }

  private ensureContext(): AudioContext | null {
    if (!this.hostAudioEnabled) return null;
    if (typeof window === 'undefined') return null;

    if (!this.ctx) {
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return null;
      try {
        this.ctx = new AudioCtor();
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = this.isEffectivelyAudible ? 0.85 : 0;
        this.masterGain.connect(this.ctx.destination);

        this.sfxGain = this.ctx.createGain();
        this.sfxGain.gain.value = 0.85;
        this.sfxGain.connect(this.masterGain);

        this.bgmGain = this.ctx.createGain();
        this.bgmGain.gain.value = 0.24;
        this.bgmGain.connect(this.masterGain);
      } catch {
        return null;
      }
    }

    if (this.ctx.state === 'suspended' && this.isEffectivelyAudible) {
      this.ctx.resume().catch(() => {
        // Autoplay restriction before first user gesture — will resume on next interaction
      });
    }

    return this.ctx;
  }

  public unlockFromGesture(): void {
    if (!this.hostAudioEnabled) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended' && this.isEffectivelyAudible) {
      ctx.resume().catch(() => {});
    }
    this.syncBgmLoop();
  }

  public setHostAudioEnabled(enabled: boolean): void {
    this.hostAudioEnabled = Boolean(enabled);
    if (!this.hostAudioEnabled) {
      this.hardSilenceAll();
      return;
    }
    if (this.ctx && this.masterGain && !this.paused) {
      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(0.85, now, 0.03);
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    }
    this.syncBgmLoop();
  }

  public setPaused(isPaused: boolean): void {
    this.paused = isPaused;
    if (isPaused) {
      this.stopBoostLoop();
      this.stopBgmTimer();
      if (this.ctx && this.masterGain) {
        const now = this.ctx.currentTime;
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setValueAtTime(0, now);
        if (this.ctx.state === 'running') {
          this.ctx.suspend().catch(() => {});
        }
      }
    } else if (this.hostAudioEnabled) {
      if (this.ctx && this.masterGain) {
        const now = this.ctx.currentTime;
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setTargetAtTime(0.85, now, 0.03);
        if (this.ctx.state === 'suspended') {
          this.ctx.resume().catch(() => {});
        }
      }
      this.syncBgmLoop();
    }
  }

  /**
   * Toggle subordinate ambient BGM preference.
   * NEVER overrides YouTube host mute!
   */
  public setBgmEnabled(enabled: boolean): void {
    this.bgmEnabled = Boolean(enabled);
    if (!this.hostAudioEnabled) {
      this.stopBgmTimer();
      return;
    }
    if (this.bgmEnabled) {
      this.ensureContext();
    }
    this.syncBgmLoop();
  }

  public toggleBgm(): boolean {
    this.setBgmEnabled(!this.bgmEnabled);
    return this.bgmEnabled;
  }

  public resetRunAudioState(): void {
    this.pickupStreak = 0;
    this.stopBoostLoop();
  }

  private hardSilenceAll(): void {
    this.stopBoostLoop();
    this.stopBgmTimer();
    if (this.ctx && this.masterGain) {
      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setValueAtTime(0, now);
      if (this.ctx.state === 'running') {
        this.ctx.suspend().catch(() => {});
      }
    }
  }

  private syncBgmLoop(): void {
    const shouldPlay = this.bgmEnabled && this.hostAudioEnabled && !this.paused;
    if (!shouldPlay) {
      this.stopBgmTimer();
      return;
    }
    if (this.bgmTimer !== null) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    this.scheduleBgmBeat();
    this.bgmTimer = window.setInterval(() => {
      if (!this.bgmEnabled || !this.hostAudioEnabled || this.paused) {
        this.stopBgmTimer();
        return;
      }
      this.scheduleBgmBeat();
    }, 340);
  }

  private stopBgmTimer(): void {
    if (this.bgmTimer !== null) {
      window.clearInterval(this.bgmTimer);
      this.bgmTimer = null;
    }
  }

  private scheduleBgmBeat(): void {
    if (!this.ctx || !this.bgmGain || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const step = this.bgmStep % 8;
    this.bgmStep += 1;

    // Warm dark-indigo sub pulse every 2 steps
    if (step % 2 === 0) {
      const bassOsc = this.ctx.createOscillator();
      const bassFilter = this.ctx.createBiquadFilter();
      const bassEnv = this.ctx.createGain();
      bassOsc.type = 'triangle';
      bassOsc.frequency.setValueAtTime(BGM_BASS_HZ[step], now);
      bassFilter.type = 'lowpass';
      bassFilter.frequency.setValueAtTime(220, now);
      bassEnv.gain.setValueAtTime(0.001, now);
      bassEnv.gain.linearRampToValueAtTime(0.32, now + 0.04);
      bassEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.6);

      bassOsc.connect(bassFilter);
      bassFilter.connect(bassEnv);
      bassEnv.connect(this.bgmGain);
      bassOsc.start(now);
      bassOsc.stop(now + 0.62);
    }

    // Soft cyber-hex crystal pluck
    const arpOsc = this.ctx.createOscillator();
    const arpEnv = this.ctx.createGain();
    arpOsc.type = 'sine';
    arpOsc.frequency.setValueAtTime(BGM_ARP_HZ[step], now);
    arpEnv.gain.setValueAtTime(0.001, now);
    arpEnv.gain.linearRampToValueAtTime(0.11, now + 0.02);
    arpEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.28);

    arpOsc.connect(arpEnv);
    arpEnv.connect(this.bgmGain);
    arpOsc.start(now);
    arpOsc.stop(now + 0.3);
  }

  public playOrbPickup(orbValue: number, isLoot: boolean): void {
    if (!this.isEffectivelyAudible) return;
    const nowMs = performance.now();
    if (nowMs - this.lastPickupMs < 48) return;

    if (nowMs - this.lastPickupMs < 460) {
      this.pickupStreak = Math.min(this.pickupStreak + 1, PENTATONIC_HZ.length - 1);
    } else {
      this.pickupStreak = 0;
    }
    this.lastPickupMs = nowMs;

    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;
    const now = ctx.currentTime;

    const baseHz = PENTATONIC_HZ[this.pickupStreak] * (isLoot ? 1.12 : 1.0);
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = isLoot || orbValue >= 5 ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(baseHz, now);
    osc.frequency.exponentialRampToValueAtTime(baseHz * 1.28, now + 0.08);

    const vol = isLoot ? 0.16 : 0.1;
    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(vol, now + 0.012);
    env.gain.exponentialRampToValueAtTime(0.001, now + (isLoot ? 0.17 : 0.11));

    osc.connect(env);
    env.connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.19);
  }

  public setBoostLoop(active: boolean): void {
    if (!active || !this.isEffectivelyAudible) {
      if (this.boostActive) {
        this.stopBoostLoop();
      }
      return;
    }
    if (this.boostActive) return;

    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const subOsc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(118, now);
    osc.frequency.linearRampToValueAtTime(148, now + 0.18);

    subOsc.type = 'sine';
    subOsc.frequency.setValueAtTime(64, now);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(420, now);
    filter.Q.setValueAtTime(3.2, now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.11, now + 0.08);

    osc.connect(filter);
    subOsc.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxGain);

    osc.start(now);
    subOsc.start(now);

    this.boostOsc = osc;
    this.boostSubOsc = subOsc;
    this.boostGain = gain;
    this.boostActive = true;
  }

  private stopBoostLoop(): void {
    this.boostActive = false;
    const ctx = this.ctx;
    const osc = this.boostOsc;
    const sub = this.boostSubOsc;
    const gain = this.boostGain;
    this.boostOsc = null;
    this.boostSubOsc = null;
    this.boostGain = null;

    if (!ctx || !gain) return;
    try {
      const now = ctx.currentTime;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(0.0001, now, 0.03);
      osc?.stop(now + 0.09);
      sub?.stop(now + 0.09);
    } catch {
      // Already stopped
    }
  }

  public playKillBurst(isPlayerKill: boolean): void {
    if (!this.isEffectivelyAudible) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;
    const now = ctx.currentTime;

    // Deep sub-bass shockwave boom
    const sub = ctx.createOscillator();
    const subEnv = ctx.createGain();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(isPlayerKill ? 155 : 115, now);
    sub.frequency.exponentialRampToValueAtTime(34, now + 0.34);
    subEnv.gain.setValueAtTime(0.001, now);
    subEnv.gain.linearRampToValueAtTime(isPlayerKill ? 0.36 : 0.16, now + 0.015);
    subEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.38);
    sub.connect(subEnv);
    subEnv.connect(this.sfxGain);
    sub.start(now);
    sub.stop(now + 0.4);

    // Sparkling neon shatter chord for player kills
    if (isPlayerKill) {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((hz, idx) => {
        const t = now + idx * 0.038;
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(hz, t);
        osc.frequency.exponentialRampToValueAtTime(hz * 1.04, t + 0.22);
        env.gain.setValueAtTime(0.001, t);
        env.gain.linearRampToValueAtTime(0.13, t + 0.012);
        env.gain.exponentialRampToValueAtTime(0.001, t + 0.26);
        osc.connect(env);
        env.connect(this.sfxGain!);
        osc.start(t);
        osc.stop(t + 0.28);
      });
    }
  }

  public playPlayerDeath(): void {
    this.stopBoostLoop();
    if (!this.isEffectivelyAudible) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;
    const now = ctx.currentTime;

    // Dramatic cyber power-down sweep + sub thud
    const sweep = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();
    sweep.type = 'sawtooth';
    sweep.frequency.setValueAtTime(320, now);
    sweep.frequency.exponentialRampToValueAtTime(42, now + 0.52);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1400, now);
    filter.frequency.exponentialRampToValueAtTime(140, now + 0.52);

    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(0.28, now + 0.018);
    env.gain.exponentialRampToValueAtTime(0.001, now + 0.56);

    sweep.connect(filter);
    filter.connect(env);
    env.connect(this.sfxGain);
    sweep.start(now);
    sweep.stop(now + 0.58);
  }

  public playGameStart(): void {
    if (!this.isEffectivelyAudible) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;
    const now = ctx.currentTime;

    const notes = [392.0, 523.25, 659.25];
    notes.forEach((hz, idx) => {
      const t = now + idx * 0.05;
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(hz, t);
      env.gain.setValueAtTime(0.001, t);
      env.gain.linearRampToValueAtTime(0.14, t + 0.015);
      env.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
      osc.connect(env);
      env.connect(this.sfxGain!);
      osc.start(t);
      osc.stop(t + 0.24);
    });
  }

  public playUiClick(): void {
    if (!this.isEffectivelyAudible) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain || ctx.state !== 'running') return;
    const now = ctx.currentTime;

    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(640, now);
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.05);
    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(0.09, now + 0.008);
    env.gain.exponentialRampToValueAtTime(0.001, now + 0.07);
    osc.connect(env);
    env.connect(this.sfxGain);
    osc.start(now);
    osc.stop(now + 0.08);
  }
}
