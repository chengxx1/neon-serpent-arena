import type { ArenaAudioSynth } from '../audio/synth';
import { createBotBrain, updateBotAI, type SegmentRef } from './botAI';
import {
  ARENA_RADIUS,
  BOT_CALLSIGNS,
  BOT_COUNT,
  BOT_PALETTES,
  BOT_SPAWN_BUFFER_FROM_PLAYER,
  HEX_SIZE,
  KILL_BONUS_SCORE,
  MAX_TOTAL_ORBS,
  MIN_BOOST_MASS,
  ORB_COLORS,
  PLAYER_PALETTE,
  PLAYER_SPAWN_SHIELD_SEC,
  PLAYER_START_MASS,
  SCORE_PER_ORB_VALUE,
  TARGET_AMBIENT_ORBS,
} from './constants';
import { GlowSpriteCache } from './glowCache';
import { createSerpent, distanceSq, normalizeAngle, stepSerpent } from './serpent';
import { SpatialHash } from './spatialHash';
import type {
  EnergyOrb,
  FloatingCallout,
  GameDebugSnapshot,
  GamePhase,
  HudSnapshot,
  LayoutMode,
  LeaderboardEntry,
  OrbKind,
  Particle,
  Serpent,
  Shockwave,
  TouchRingState,
} from './types';

interface PendingBotRespawn {
  slotIndex: number;
  timer: number;
}

interface StarMote {
  x: number;
  y: number;
  r: number;
  alpha: number;
  phase: number;
  color: string;
}

export interface ArenaCallbacks {
  onHudUpdate: (snapshot: HudSnapshot) => void;
  onScoreMilestone: (score: number, bestScore: number, length: number, kills: number) => void;
  onGameOver: (score: number, bestScore: number, length: number, kills: number, reason: string) => void;
  onKillBanner: (text: string, color: string) => void;
}

export class ArenaEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly minimapCanvas: HTMLCanvasElement;
  private readonly minimapCtx: CanvasRenderingContext2D;
  private readonly audio: ArenaAudioSynth;
  private readonly callbacks: ArenaCallbacks;
  private readonly glowCache = new GlowSpriteCache();

  // Viewport & DPR
  private viewWidth = 1280;
  private viewHeight = 720;
  private dpr = 1;
  private layoutMode: LayoutMode = 'desktop';

  // Simulation state
  private phase: GamePhase = 'title';
  private pausedByHost = false;
  private phaseBeforeHostPause: GamePhase = 'title';
  private manuallyPausedBeforeHost = false;

  private serpents: Serpent[] = [];
  private player: Serpent | null = null;
  private orbs: EnergyOrb[] = [];
  private particles: Particle[] = [];
  private shockwaves: Shockwave[] = [];
  private callouts: FloatingCallout[] = [];
  private pendingRespawns: PendingBotRespawn[] = [];
  private stars: StarMote[] = [];

  private readonly orbGrid = new SpatialHash<EnergyOrb>(160);
  private readonly segmentGrid = new SpatialHash<SegmentRef>(140);
  private readonly orbQueryBuf: EnergyOrb[] = [];
  private readonly segQueryBuf: SegmentRef[] = [];

  private nextEntityId = 1;
  private nextOrbId = 1;

  // Scores & persistence mirrors
  private score = 0;
  private bestScore = 0;
  private deathReason = '';
  private simTime = 0;
  private hudEmitAccum = 0;
  private lastMilestoneSaveAt = 0;
  private lastSavedScore = 0;
  private cachedLeaderboard: LeaderboardEntry[] = [];
  private cachedPlayerRank = 1;

  // Camera & game-feel juice (real-time trauma^2 shake + overlapping-safe hit-stop)
  private camX = 0;
  private camY = 0;
  private camZoom = 1.0;
  private shakeTrauma = 0;
  private shakePhase = 0;
  private shakeOffsetX = 0;
  private shakeOffsetY = 0;
  private hitStopUntilMs = 0;
  private hitStopScale = 1.0;
  private dangerPulse = 0;

  // Input state
  private readonly keysHeld = new Set<string>();
  private pointerControlMode: 'pointer' | 'keyboard' = 'pointer';
  private mouseScreenX = 640;
  private mouseScreenY = 360;
  private mouseHasMoved = false;
  private mouseButtonBoost = false;
  private boostButtonHeld = false;
  private touchRing: TouchRingState = {
    active: false,
    pointerId: null,
    originX: 0,
    originY: 0,
    currentX: 0,
    currentY: 0,
    alpha: 0,
  };

  // Loop
  private rafId: number | null = null;
  private lastFrameMs = 0;
  private running = false;

  constructor(
    canvas: HTMLCanvasElement,
    minimapCanvas: HTMLCanvasElement,
    audio: ArenaAudioSynth,
    callbacks: ArenaCallbacks,
  ) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('2D Canvas context unavailable');
    this.ctx = ctx;

    this.minimapCanvas = minimapCanvas;
    const mCtx = minimapCanvas.getContext('2d');
    if (!mCtx) throw new Error('Minimap 2D Canvas context unavailable');
    this.minimapCtx = mCtx;

    this.audio = audio;
    this.callbacks = callbacks;

    this.initBackgroundStars();
    this.handleResize();
    this.setupTitleShowcase();
  }

  private initBackgroundStars(): void {
    const palette = ['#4cc9ff', '#8b7dff', '#ff64b4', '#5effc8', '#dbeafe'];
    this.stars = [];
    for (let i = 0; i < 160; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * (ARENA_RADIUS + 420);
      this.stars.push({
        x: Math.cos(a) * r,
        y: Math.sin(a) * r,
        r: 1.0 + Math.random() * 2.1,
        alpha: 0.16 + Math.random() * 0.36,
        phase: Math.random() * Math.PI * 2,
        color: palette[i % palette.length],
      });
    }
  }

  public setSavedBestScore(savedBest: number): void {
    this.bestScore = Math.max(this.bestScore, Math.floor(savedBest));
    this.emitHud(true);
  }

  public getPhase(): GamePhase {
    return this.phase;
  }

  public isPausedByHost(): boolean {
    return this.pausedByHost;
  }

  public getBestScore(): number {
    return this.bestScore;
  }

  public getScore(): number {
    return Math.floor(this.score);
  }

  public getLayoutMode(): LayoutMode {
    return this.layoutMode;
  }

  public handleResize(): void {
    const w = Math.max(320, window.innerWidth || 1280);
    const h = Math.max(320, window.innerHeight || 720);
    this.viewWidth = w;
    this.viewHeight = h;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.layoutMode = w < 768 ? 'mobile' : 'desktop';

    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;

    const miniCss = this.layoutMode === 'mobile' ? 92 : 122;
    this.minimapCanvas.width = Math.round(miniCss * this.dpr);
    this.minimapCanvas.height = Math.round(miniCss * this.dpr);
    this.minimapCanvas.style.width = `${miniCss}px`;
    this.minimapCanvas.style.height = `${miniCss}px`;

    if (!this.mouseHasMoved) {
      this.mouseScreenX = w * 0.65;
      this.mouseScreenY = h * 0.5;
    }
  }

  /**
   * Renders a single frame immediately (used before calling ytSdk.firstFrameReady()).
   */
  public renderSingleFrame(): void {
    this.render();
    this.renderMinimap();
  }

  public startLoop(): void {
    if (this.running) return;
    this.running = true;
    this.lastFrameMs = performance.now();
    const tick = (nowMs: number) => {
      if (!this.running) return;
      const realDt = Math.min(0.05, Math.max(0.001, (nowMs - this.lastFrameMs) / 1000));
      this.lastFrameMs = nowMs;
      this.update(realDt, nowMs);
      this.render();
      this.renderMinimap();
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  public stopLoop(): void {
    this.running = false;
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  /**
   * Sets up a vibrant live-action AI backdrop for the translucent Title overlay.
   */
  private setupTitleShowcase(): void {
    this.phase = 'title';
    this.serpents = [];
    this.player = null;
    this.orbs = [];
    this.particles = [];
    this.shockwaves = [];
    this.callouts = [];
    this.pendingRespawns = [];
    this.score = 0;
    this.deathReason = '';
    this.camX = 0;
    this.camY = 0;
    this.camZoom = this.layoutMode === 'mobile' ? 0.84 : 0.94;
    this.shakeTrauma = 0;
    this.hitStopUntilMs = 0;

    this.populateInitialOrbs(false);
    for (let i = 0; i < BOT_COUNT; i++) {
      this.spawnBot(i, false);
    }
    this.rebuildSpatialHashes();
    this.recomputeLeaderboard();
    this.emitHud(true);
  }

  public startGame(): void {
    if (this.pausedByHost) return;

    this.audio.unlockFromGesture();
    this.audio.resetRunAudioState();
    this.audio.playGameStart();

    this.phase = 'playing';
    this.serpents = [];
    this.orbs = [];
    this.particles = [];
    this.shockwaves = [];
    this.callouts = [];
    this.pendingRespawns = [];
    this.score = 0;
    this.lastSavedScore = 0;
    this.lastMilestoneSaveAt = 0;
    this.deathReason = '';
    this.shakeTrauma = 0;
    this.hitStopUntilMs = 0;
    this.hitStopScale = 1.0;
    this.mouseButtonBoost = false;
    this.boostButtonHeld = false;
    this.touchRing.active = false;
    this.touchRing.pointerId = null;
    this.touchRing.alpha = 0;
    this.pointerControlMode = 'pointer';

    // Spawn player safely at arena center facing right (angle = 0) with 3s spawn shield
    const player = createSerpent({
      id: this.nextEntityId++,
      name: 'YOU',
      isPlayer: true,
      palette: PLAYER_PALETTE,
      x: 0,
      y: 0,
      angle: 0,
      mass: PLAYER_START_MASS,
      spawnShieldTimer: PLAYER_SPAWN_SHIELD_SEC,
      brain: null,
    });
    this.player = player;
    this.serpents.push(player);

    // Position default virtual aim straight ahead so player glides smoothly forward immediately
    this.mouseScreenX = this.viewWidth * 0.5 + 180;
    this.mouseScreenY = this.viewHeight * 0.5;
    this.camX = 0;
    this.camY = 0;
    this.camZoom = this.computeTargetZoom(player);

    // Populate generous starter orbs around player + ambient field across the arena
    this.populateInitialOrbs(true);

    // Spawn all 10 rival bots safely outside the player's starting buffer
    for (let i = 0; i < BOT_COUNT; i++) {
      this.spawnBot(i, true);
    }

    this.rebuildSpatialHashes();
    this.recomputeLeaderboard();
    this.emitHud(true);
  }

  public restartGame(): void {
    if (this.pausedByHost) return;
    this.startGame();
  }

  public pauseManual(): void {
    if (this.pausedByHost) return;
    if (this.phase !== 'playing') return;
    this.phase = 'paused';
    this.clearTransientInputs();
    this.audio.setPaused(true);
    this.emitHud(true);
  }

  public resumeManual(): void {
    if (this.pausedByHost) return;
    if (this.phase !== 'paused') return;
    this.phase = 'playing';
    this.lastFrameMs = performance.now();
    this.audio.setPaused(false);
    this.emitHud(true);
  }

  public handleHostPause(): void {
    if (this.pausedByHost) return;
    this.pausedByHost = true;
    this.phaseBeforeHostPause = this.phase;
    this.manuallyPausedBeforeHost = this.phase === 'paused';
    if (this.phase === 'playing') {
      this.phase = 'paused';
    }
    this.clearTransientInputs();
    this.audio.setPaused(true);
    this.emitHud(true);
  }

  public handleHostResume(): void {
    if (!this.pausedByHost) return;
    this.pausedByHost = false;
    this.lastFrameMs = performance.now();

    if (this.phaseBeforeHostPause === 'playing' && !this.manuallyPausedBeforeHost) {
      this.phase = 'playing';
      this.audio.setPaused(false);
    } else if (this.phaseBeforeHostPause === 'paused') {
      this.phase = 'paused';
      this.audio.setPaused(true);
    } else {
      this.phase = this.phaseBeforeHostPause;
      this.audio.setPaused(false);
    }
    this.emitHud(true);
  }

  private clearTransientInputs(): void {
    this.keysHeld.clear();
    this.mouseButtonBoost = false;
    this.boostButtonHeld = false;
    this.touchRing.active = false;
    this.touchRing.pointerId = null;
    this.audio.setBoostLoop(false);
  }

  // ---- Input Handlers ----

  public onPointerDown(e: PointerEvent): void {
    this.audio.unlockFromGesture();
    if (this.phase !== 'playing' || this.pausedByHost) return;

    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    this.pointerControlMode = 'pointer';

    if (e.pointerType === 'mouse') {
      this.mouseScreenX = x;
      this.mouseScreenY = y;
      this.mouseHasMoved = true;
      if (e.button === 0) {
        this.mouseButtonBoost = true;
      }
      this.steerPlayerTowardScreenPoint(x, y);
    } else {
      // Touch / pen drag steering with floating direction ring
      if (this.touchRing.pointerId === null) {
        this.touchRing.active = true;
        this.touchRing.pointerId = e.pointerId;
        this.touchRing.originX = x;
        this.touchRing.originY = y;
        this.touchRing.currentX = x;
        this.touchRing.currentY = y;
        this.touchRing.alpha = 1;
        // Immediate tap-steer toward tapped direction relative to player
        this.steerPlayerTowardScreenPoint(x, y);
      }
    }
  }

  public onPointerMove(e: PointerEvent): void {
    if (this.phase !== 'playing' || this.pausedByHost) return;

    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (e.pointerType === 'mouse') {
      this.mouseScreenX = x;
      this.mouseScreenY = y;
      this.mouseHasMoved = true;
      this.pointerControlMode = 'pointer';
      this.steerPlayerTowardScreenPoint(x, y);
    } else if (this.touchRing.active && this.touchRing.pointerId === e.pointerId) {
      this.pointerControlMode = 'pointer';
      this.touchRing.currentX = x;
      this.touchRing.currentY = y;
      const dx = x - this.touchRing.originX;
      const dy = y - this.touchRing.originY;
      if (dx * dx + dy * dy >= 64) {
        if (this.player) {
          this.player.targetAngle = Math.atan2(dy, dx);
        }
      } else {
        this.steerPlayerTowardScreenPoint(x, y);
      }
    }
  }

  public onPointerUp(e: PointerEvent): void {
    if (e.pointerType === 'mouse') {
      this.mouseButtonBoost = false;
    } else if (this.touchRing.pointerId === e.pointerId) {
      this.touchRing.active = false;
      this.touchRing.pointerId = null;
    }
  }

  public setBoostButtonHeld(held: boolean): void {
    if (held) {
      this.audio.unlockFromGesture();
    }
    this.boostButtonHeld = held && this.phase === 'playing' && !this.pausedByHost;
  }

  public onKeyDown(e: KeyboardEvent): void {
    const code = e.code;

    if (this.pausedByHost) {
      return;
    }

    // Start from Title with Space or Enter (ignore key repeat)
    if (this.phase === 'title' && !e.repeat && (code === 'Space' || code === 'Enter')) {
      e.preventDefault();
      this.startGame();
      return;
    }

    // Replay from Game Over with Space or Enter
    if (this.phase === 'gameover' && !e.repeat && (code === 'Space' || code === 'Enter')) {
      e.preventDefault();
      this.restartGame();
      return;
    }

    // Toggle manual pause with P / Escape
    if (!e.repeat && (code === 'KeyP' || code === 'Escape')) {
      if (this.phase === 'playing') {
        e.preventDefault();
        this.pauseManual();
        return;
      }
      if (this.phase === 'paused') {
        e.preventDefault();
        this.resumeManual();
        return;
      }
    }

    if (
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight' ||
      code === 'KeyW' ||
      code === 'KeyA' ||
      code === 'KeyS' ||
      code === 'KeyD' ||
      code === 'Space' ||
      code === 'ShiftLeft' ||
      code === 'ShiftRight'
    ) {
      e.preventDefault();
      this.audio.unlockFromGesture();
      this.keysHeld.add(code);
      if (
        code !== 'Space' &&
        code !== 'ShiftLeft' &&
        code !== 'ShiftRight'
      ) {
        this.pointerControlMode = 'keyboard';
      }
    }
  }

  public onKeyUp(e: KeyboardEvent): void {
    this.keysHeld.delete(e.code);
  }

  private steerPlayerTowardScreenPoint(screenX: number, screenY: number): void {
    const player = this.player;
    if (!player || !player.alive) return;
    const playerScreenX = this.viewWidth * 0.5 + (player.x - this.camX) * this.camZoom;
    const playerScreenY = this.viewHeight * 0.5 + (player.y - this.camY) * this.camZoom;
    const dx = screenX - playerScreenX;
    const dy = screenY - playerScreenY;
    if (dx * dx + dy * dy > 16) {
      player.targetAngle = Math.atan2(dy, dx);
    }
  }

  private updatePlayerInputs(): boolean {
    const player = this.player;
    if (!player || !player.alive) return false;

    // 8-way keyboard steering when any directional key is held
    let kx = 0;
    let ky = 0;
    if (this.keysHeld.has('ArrowLeft') || this.keysHeld.has('KeyA')) kx -= 1;
    if (this.keysHeld.has('ArrowRight') || this.keysHeld.has('KeyD')) kx += 1;
    if (this.keysHeld.has('ArrowUp') || this.keysHeld.has('KeyW')) ky -= 1;
    if (this.keysHeld.has('ArrowDown') || this.keysHeld.has('KeyS')) ky += 1;

    if (kx !== 0 || ky !== 0) {
      this.pointerControlMode = 'keyboard';
      player.targetAngle = Math.atan2(ky, kx);
    } else if (this.pointerControlMode === 'pointer') {
      if (this.touchRing.active) {
        const dx = this.touchRing.currentX - this.touchRing.originX;
        const dy = this.touchRing.currentY - this.touchRing.originY;
        if (dx * dx + dy * dy >= 64) {
          player.targetAngle = Math.atan2(dy, dx);
        }
      } else if (this.mouseHasMoved) {
        this.steerPlayerTowardScreenPoint(this.mouseScreenX, this.mouseScreenY);
      }
    }

    const wantsBoost =
      this.mouseButtonBoost ||
      this.boostButtonHeld ||
      this.keysHeld.has('Space') ||
      this.keysHeld.has('ShiftLeft') ||
      this.keysHeld.has('ShiftRight');

    return wantsBoost;
  }

  // ---- Spawning & Orbs ----

  private populateInitialOrbs(includeStarterScatter: boolean): void {
    if (includeStarterScatter) {
      // Welcoming lead-in orb ribbon straight ahead of player spawn (angle = 0)
      const leadDists = [84, 132, 184, 240];
      leadDists.forEach((d, idx) => {
        this.spawnOrb(d, (idx % 2 === 0 ? -1 : 1) * 8, idx === 3 ? 'mega' : 'ambient', idx % ORB_COLORS.length);
      });

      // Generous radial rings of radiant orbs right around (0, 0) so ANY direction scores immediately
      const rings = [
        { radius: 105, count: 8 },
        { radius: 185, count: 12 },
        { radius: 280, count: 14 },
      ];
      let colorStep = 0;
      for (const ring of rings) {
        for (let i = 0; i < ring.count; i++) {
          const a = (i / ring.count) * Math.PI * 2 + ring.radius * 0.01;
          const jitterR = ring.radius + (Math.random() - 0.5) * 24;
          const kind: OrbKind = i % 5 === 0 ? 'mega' : 'ambient';
          this.spawnOrb(
            Math.cos(a) * jitterR,
            Math.sin(a) * jitterR,
            kind,
            colorStep % ORB_COLORS.length,
          );
          colorStep++;
        }
      }
    }

    // Populate ambient clusters across the spacious circular arena
    while (this.orbs.length < TARGET_AMBIENT_ORBS) {
      const clusterAngle = Math.random() * Math.PI * 2;
      const clusterRadius = Math.sqrt(Math.random()) * (ARENA_RADIUS - 160);
      const cx = Math.cos(clusterAngle) * clusterRadius;
      const cy = Math.sin(clusterAngle) * clusterRadius;

      const clusterSize = Math.random() < 0.35 ? 4 + Math.floor(Math.random() * 4) : 1;
      const baseColor = Math.floor(Math.random() * ORB_COLORS.length);
      for (let c = 0; c < clusterSize && this.orbs.length < TARGET_AMBIENT_ORBS; c++) {
        const ox = cx + (Math.random() - 0.5) * 110;
        const oy = cy + (Math.random() - 0.5) * 110;
        if (Math.hypot(ox, oy) > ARENA_RADIUS - 110) continue;
        const kind: OrbKind = Math.random() < 0.14 ? 'mega' : 'ambient';
        this.spawnOrb(ox, oy, kind, (baseColor + c) % ORB_COLORS.length);
      }
    }
  }

  private spawnOrb(
    x: number,
    y: number,
    kind: OrbKind,
    colorIndex?: number,
    customValue?: number,
  ): EnergyOrb {
    const idx = colorIndex !== undefined ? colorIndex % ORB_COLORS.length : Math.floor(Math.random() * ORB_COLORS.length);
    const col = ORB_COLORS[idx];

    let value: number;
    let radius: number;
    let maxAge = 0;

    if (kind === 'loot') {
      value = customValue ?? 5 + Math.floor(Math.random() * 5);
      radius = 8.5 + Math.min(5.5, value * 0.55);
      maxAge = 34;
    } else if (kind === 'mega') {
      value = customValue ?? 4 + Math.floor(Math.random() * 3);
      radius = 8.2 + value * 0.45;
    } else if (kind === 'trail') {
      value = 1;
      radius = 5.4;
      maxAge = 18;
    } else {
      value = 1 + (Math.random() < 0.35 ? 1 : 0);
      radius = 5.5 + value * 1.15;
    }

    const orb: EnergyOrb = {
      id: this.nextOrbId++,
      x,
      y,
      baseX: x,
      baseY: y,
      vx: 0,
      vy: 0,
      value,
      scoreValue: value * SCORE_PER_ORB_VALUE,
      radius,
      colorIndex: idx,
      color: col.color,
      glow: col.glow,
      kind,
      phase: Math.random() * Math.PI * 2,
      age: 0,
      maxAge,
      magnetTargetId: null,
    };

    this.orbs.push(orb);
    return orb;
  }

  private spawnBot(slotIndex: number, keepSafeFromPlayer: boolean): void {
    const callsign = BOT_CALLSIGNS[slotIndex % BOT_CALLSIGNS.length];
    const palette = BOT_PALETTES[slotIndex % BOT_PALETTES.length];

    let spawnX = 0;
    let spawnY = 0;
    const px = this.player?.alive ? this.player.x : 0;
    const py = this.player?.alive ? this.player.y : 0;

    // Distribute bots cleanly around radial sectors, staying well away from player and wall
    for (let attempt = 0; attempt < 24; attempt++) {
      const baseSector = (slotIndex / BOT_COUNT) * Math.PI * 2;
      const angle = baseSector + (Math.random() - 0.5) * 0.9 + attempt * 0.35;
      const minR = keepSafeFromPlayer ? BOT_SPAWN_BUFFER_FROM_PLAYER : 260;
      const maxR = ARENA_RADIUS - 320;
      const dist = minR + Math.random() * (maxR - minR);
      const candX = Math.cos(angle) * dist;
      const candY = Math.sin(angle) * dist;

      if (keepSafeFromPlayer && distanceSq(candX, candY, px, py) < BOT_SPAWN_BUFFER_FROM_PLAYER ** 2) {
        continue;
      }

      let tooClose = false;
      for (const other of this.serpents) {
        if (!other.alive) continue;
        if (distanceSq(candX, candY, other.x, other.y) < 260 * 260) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose || attempt === 23) {
        spawnX = candX;
        spawnY = candY;
        break;
      }
    }

    // Point initially roughly tangent/inward so bots don't immediately face the wall
    const inward = Math.atan2(-spawnY, -spawnX);
    const angle = normalizeAngle(inward + (Math.random() - 0.5) * 1.4);
    const startMass = 22 + Math.floor(Math.random() * 52);

    const bot = createSerpent({
      id: this.nextEntityId++,
      name: callsign,
      isPlayer: false,
      palette,
      x: spawnX,
      y: spawnY,
      angle,
      mass: startMass,
      spawnShieldTimer: 1.4,
      brain: createBotBrain(slotIndex),
    });

    this.serpents.push(bot);
  }

  // ---- Main Simulation Step ----

  private update(realDt: number, nowMs: number): void {
    // Always decay visual camera shake & touch ring smoothly in real time
    this.updateCameraShake(realDt);
    if (!this.touchRing.active && this.touchRing.alpha > 0) {
      this.touchRing.alpha = Math.max(0, this.touchRing.alpha - realDt * 4.5);
    }

    // Resolve overlapping-safe hit-stop in real time
    if (this.hitStopUntilMs > 0 && nowMs >= this.hitStopUntilMs) {
      this.hitStopUntilMs = 0;
      this.hitStopScale = 1.0;
    }

    if (this.phase === 'paused' || this.pausedByHost) {
      return;
    }

    const simDt = realDt * this.hitStopScale;
    this.simTime += simDt;

    // 1. Rebuild spatial hashes for fast AI & collision checks
    this.rebuildSpatialHashes();

    // 2. Step player & AI serpents
    let playerBoostAudio = false;
    for (let i = 0; i < this.serpents.length; i++) {
      const s = this.serpents[i];
      if (!s.alive) continue;

      let wantsBoost = false;
      if (s.isPlayer) {
        if (this.phase === 'playing') {
          wantsBoost = this.updatePlayerInputs();
        }
      } else {
        wantsBoost = updateBotAI(s, simDt, this.orbGrid, this.segmentGrid, this.player);
      }

      const { shedTrailOrbAt } = stepSerpent(s, simDt, wantsBoost);

      if (s.isPlayer) {
        playerBoostAudio = s.boosting && this.phase === 'playing';
      }

      if (shedTrailOrbAt && this.orbs.length < MAX_TOTAL_ORBS) {
        this.spawnOrb(shedTrailOrbAt.x, shedTrailOrbAt.y, 'trail', s.id % ORB_COLORS.length);
      }

      // Fiery neon boost trail sparks
      if (s.boosting && Math.random() < (s.isPlayer ? 0.65 : 0.3)) {
        const tail = s.segments[s.segments.length - 1] ?? { x: s.x, y: s.y };
        const neck = s.segments[Math.min(2, s.segments.length - 1)] ?? { x: s.x, y: s.y };
        const emitPos = Math.random() < 0.5 ? neck : tail;
        const backAngle = s.angle + Math.PI + (Math.random() - 0.5) * 0.9;
        const spd = 45 + Math.random() * 85;
        this.spawnParticle({
          x: emitPos.x + (Math.random() - 0.5) * s.radius * 0.7,
          y: emitPos.y + (Math.random() - 0.5) * s.radius * 0.7,
          vx: Math.cos(backAngle) * spd,
          vy: Math.sin(backAngle) * spd,
          radius: 2.2 + Math.random() * 2.6,
          color: s.palette.boostFire,
          maxLife: 0.24 + Math.random() * 0.2,
          additive: true,
        });
      }
    }

    this.audio.setBoostLoop(playerBoostAudio);

    // 3. Refresh segment spatial hash after movement for accurate collision resolution
    this.rebuildSegmentHash();

    // 4. Resolve serpent collisions (outer crimson wall & rival serpent bodies)
    this.resolveSerpentCollisions();

    // 5. Update orbs (gentle orbital pulse, magnetic pull, consumption)
    this.updateOrbs(simDt);

    // 6. Maintain lush ambient orb field
    this.maintainAmbientOrbs();

    // 7. Process bot respawn queue so arena stays lively with 10 rivals
    this.updateBotRespawns(simDt);

    // 8. Prune dead serpents from array
    if (this.serpents.some((s) => !s.alive)) {
      this.serpents = this.serpents.filter((s) => s.alive);
    }

    // 9. Update particles, shockwaves, floating callouts
    this.updateEffects(realDt, simDt);

    // 10. Update smooth camera follow & zoom
    this.updateCamera(realDt);

    // 11. Recompute leaderboard & emit throttled HUD snapshots
    this.hudEmitAccum += realDt;
    if (this.hudEmitAccum >= 0.08) {
      this.hudEmitAccum = 0;
      this.recomputeLeaderboard();
      this.emitHud(false);
    }

    // 12. Throttled milestone score persistence during active play
    if (
      this.phase === 'playing' &&
      this.score > 0 &&
      Math.floor(this.score) > this.lastSavedScore
    ) {
      const elapsed = nowMs - this.lastMilestoneSaveAt;
      if (this.lastSavedScore === 0 || elapsed >= 1500) {
        this.lastSavedScore = Math.floor(this.score);
        this.lastMilestoneSaveAt = nowMs;
        this.bestScore = Math.max(this.bestScore, this.lastSavedScore);
        this.callbacks.onScoreMilestone(
          this.lastSavedScore,
          this.bestScore,
          this.getPlayerLength(),
          this.player?.kills ?? 0,
        );
      }
    }
  }

  private rebuildSpatialHashes(): void {
    this.orbGrid.clear();
    for (let i = 0; i < this.orbs.length; i++) {
      const o = this.orbs[i];
      this.orbGrid.insert(o.x, o.y, o);
    }
    this.rebuildSegmentHash();
  }

  private rebuildSegmentHash(): void {
    this.segmentGrid.clear();
    for (let i = 0; i < this.serpents.length; i++) {
      const s = this.serpents[i];
      if (!s.alive) continue;
      const segs = s.segments;
      for (let j = 0; j < segs.length; j++) {
        // Taper tail collision radius gently
        const tailFrac = j > segs.length - 5 ? 0.65 + ((segs.length - j) / 5) * 0.35 : 1;
        this.segmentGrid.insert(segs[j].x, segs[j].y, {
          serpentId: s.id,
          x: segs[j].x,
          y: segs[j].y,
          radius: s.radius * tailFrac,
          isHead: j === 0,
        });
      }
    }
  }

  private resolveSerpentCollisions(): void {
    const eliminations: Array<{ victim: Serpent; killer: Serpent | null; reason: string }> = [];

    for (let i = 0; i < this.serpents.length; i++) {
      const s = this.serpents[i];
      if (!s.alive) continue;

      // A. Outer crimson boundary barrier check
      const distFromOrigin = Math.hypot(s.x, s.y);
      if (distFromOrigin + s.radius * 0.72 >= ARENA_RADIUS) {
        eliminations.push({
          victim: s,
          killer: null,
          reason: 'Struck the Crimson Boundary Barrier',
        });
        continue;
      }

      // Skip rival-body collision while spawn-shielded
      if (s.spawnShieldTimer > 0) continue;

      // B. Head vs rival body/head check via spatial hash
      const queryR = s.radius + 42;
      this.segmentGrid.query(s.x, s.y, queryR, this.segQueryBuf);

      let hitKillerId: number | null = null;
      let hitHeadOn = false;

      for (let j = 0; j < this.segQueryBuf.length; j++) {
        const seg = this.segQueryBuf[j];
        if (seg.serpentId === s.id) continue;

        const hitDist = s.radius * 0.72 + seg.radius * 0.78;
        const dSq = distanceSq(s.x, s.y, seg.x, seg.y);
        if (dSq >= hitDist * hitDist) continue;

        const other = this.serpents.find((cand) => cand.id === seg.serpentId && cand.alive);
        if (!other || other.spawnShieldTimer > 0) continue;

        if (seg.isHead) {
          // Head-to-head tiebreaker: larger mass wins (player gets slight tiebreaker edge)
          const myEdge = s.mass + (s.isPlayer ? 4 : 0);
          const otherEdge = other.mass + (other.isPlayer ? 4 : 0);
          if (myEdge >= otherEdge) {
            continue;
          }
          hitHeadOn = true;
        }

        hitKillerId = other.id;
        break;
      }

      if (hitKillerId !== null) {
        const killer = this.serpents.find((cand) => cand.id === hitKillerId) ?? null;
        const reason = killer
          ? hitHeadOn
            ? `Outclassed head-on by ${killer.name}`
            : `Intercepted by ${killer.name}`
          : 'Eliminated in arena collision';
        eliminations.push({ victim: s, killer, reason });
      }
    }

    for (const elim of eliminations) {
      if (!elim.victim.alive) continue;
      this.eliminateSerpent(elim.victim, elim.killer, elim.reason);
    }
  }

  private eliminateSerpent(victim: Serpent, killer: Serpent | null, reason: string): void {
    victim.alive = false;

    // Convert defeated serpent's spine into a rich shimmering ribbon of high-value loot orbs!
    const segs = victim.segments;
    const totalDropMass = Math.max(18, Math.min(260, victim.mass * 0.85));
    const step = Math.max(1, Math.floor(segs.length / 24));
    const lootPoints = Math.max(1, Math.ceil(segs.length / step));
    const valuePerOrb = Math.max(4, Math.min(12, Math.round(totalDropMass / lootPoints)));
    const baseColorIdx = victim.id % ORB_COLORS.length;

    for (let i = 0; i < segs.length; i += step) {
      if (this.orbs.length >= MAX_TOTAL_ORBS + 60) break;
      const seg = segs[i];
      const jitterX = (Math.random() - 0.5) * victim.radius * 0.9;
      const jitterY = (Math.random() - 0.5) * victim.radius * 0.9;
      const ox = seg.x + jitterX;
      const oy = seg.y + jitterY;
      // Keep loot inside boundary
      const d = Math.hypot(ox, oy);
      const scale = d > ARENA_RADIUS - 70 ? (ARENA_RADIUS - 70) / d : 1;
      const orb = this.spawnOrb(
        ox * scale,
        oy * scale,
        'loot',
        (baseColorIdx + (i % 3)) % ORB_COLORS.length,
        valuePerOrb,
      );
      orb.color = victim.palette.primary;
      orb.glow = victim.palette.glow;
    }

    // Juicy shockwave ring + radial particle burst
    const distToCam = Math.hypot(victim.x - this.camX, victim.y - this.camY);
    const isNearView = distToCam < 1100;

    if (isNearView || victim.isPlayer || killer?.isPlayer) {
      this.shockwaves.push({
        x: victim.x,
        y: victim.y,
        radius: victim.radius,
        maxRadius: 155 + victim.radius * 3.8,
        color: victim.palette.primary,
        alpha: 0.95,
        lineWidth: 5.5,
        life: 0,
        maxLife: 0.48,
      });

      const burstCount = victim.isPlayer || killer?.isPlayer ? 36 : 18;
      for (let p = 0; p < burstCount; p++) {
        const a = (p / burstCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
        const spd = 75 + Math.random() * 260;
        const originSeg = segs[Math.min(segs.length - 1, Math.floor(Math.random() * Math.min(segs.length, 14)))];
        this.spawnParticle({
          x: originSeg.x,
          y: originSeg.y,
          vx: Math.cos(a) * spd,
          vy: Math.sin(a) * spd,
          radius: 2.8 + Math.random() * 4.2,
          color: p % 3 === 0 ? '#ffffff' : victim.palette.primary,
          maxLife: 0.42 + Math.random() * 0.38,
          additive: true,
        });
      }
    }

    // Credit killer & fire game-feel feedback tiers
    if (killer && killer.alive) {
      killer.kills += 1;
      if (killer.isPlayer && this.phase === 'playing') {
        this.score += KILL_BONUS_SCORE;
        this.bestScore = Math.max(this.bestScore, Math.floor(this.score));
        this.addTrauma(0.68);
        this.triggerHitStop(0.058, 0.14);
        this.audio.playKillBurst(true);
        this.spawnCallout(victim.x, victim.y - 16, `+${KILL_BONUS_SCORE} ELIMINATED!`, '#ffe159', 1.2);
        this.callbacks.onKillBanner(`ELIMINATED ${victim.name}  +${KILL_BONUS_SCORE}`, victim.palette.primary);
      } else if (isNearView) {
        this.addTrauma(0.24 * Math.max(0.2, 1 - distToCam / 1100));
        this.audio.playKillBurst(false);
      }
    } else if (!victim.isPlayer && isNearView) {
      this.addTrauma(0.18 * Math.max(0.2, 1 - distToCam / 1100));
      this.audio.playKillBurst(false);
    }

    // Handle Player Death vs Bot Respawn
    if (victim.isPlayer && this.phase === 'playing') {
      this.phase = 'gameover';
      this.deathReason = reason;
      this.addTrauma(0.95);
      this.triggerHitStop(0.11, 0.08);
      this.audio.playPlayerDeath();
      this.clearTransientInputs();

      const finalScore = Math.floor(this.score);
      this.bestScore = Math.max(this.bestScore, finalScore);
      this.recomputeLeaderboard();
      this.emitHud(true);
      this.callbacks.onGameOver(
        finalScore,
        this.bestScore,
        Math.floor(victim.mass),
        victim.kills,
        reason,
      );
    } else if (!victim.isPlayer) {
      const slotIdx = BOT_CALLSIGNS.indexOf(victim.name);
      this.pendingRespawns.push({
        slotIndex: slotIdx >= 0 ? slotIdx : Math.floor(Math.random() * BOT_COUNT),
        timer: 2.0 + Math.random() * 1.2,
      });
    }
  }

  private updateOrbs(dt: number): void {
    // Let alive serpents magnetically pull and eat nearby orbs
    const consumedOrbIds = new Set<number>();

    for (let i = 0; i < this.serpents.length; i++) {
      const s = this.serpents[i];
      if (!s.alive) continue;

      const magnetRadius = s.radius + 46;
      const eatRadius = s.radius + 11;
      this.orbGrid.query(s.x, s.y, magnetRadius, this.orbQueryBuf);

      for (let j = 0; j < this.orbQueryBuf.length; j++) {
        const orb = this.orbQueryBuf[j];
        if (consumedOrbIds.has(orb.id)) continue;

        const dx = s.x - orb.x;
        const dy = s.y - orb.y;
        const dSq = dx * dx + dy * dy;

        if (dSq <= (eatRadius + orb.radius) * (eatRadius + orb.radius)) {
          consumedOrbIds.add(orb.id);
          s.mass += orb.value;
          s.mouthPop = 1.0;

          if (s.isPlayer && this.phase === 'playing') {
            this.score += orb.scoreValue;
            if (Math.floor(this.score) > this.bestScore) {
              this.bestScore = Math.floor(this.score);
            }
            this.audio.playOrbPickup(orb.value, orb.kind === 'loot');

            // Small-tier pickup sparkle + floating score on mega/loot orbs
            const sparkCount = orb.kind === 'loot' ? 5 : 3;
            for (let p = 0; p < sparkCount; p++) {
              const a = Math.random() * Math.PI * 2;
              const spd = 45 + Math.random() * 90;
              this.spawnParticle({
                x: orb.x,
                y: orb.y,
                vx: Math.cos(a) * spd,
                vy: Math.sin(a) * spd,
                radius: 1.8 + Math.random() * 2.0,
                color: orb.color,
                maxLife: 0.22 + Math.random() * 0.14,
                additive: true,
              });
            }

            if (orb.kind === 'loot' || orb.kind === 'mega') {
              this.spawnCallout(orb.x, orb.y - 8, `+${orb.scoreValue}`, orb.color, 0.92);
            }
          }
        } else if (dSq <= magnetRadius * magnetRadius) {
          // Smooth eased magnetic pull toward serpent mouth
          const dist = Math.sqrt(dSq) || 1;
          const pullStrength = (1 - dist / magnetRadius) * 420;
          orb.x += (dx / dist) * pullStrength * dt;
          orb.y += (dy / dist) * pullStrength * dt;
          orb.baseX = orb.x;
          orb.baseY = orb.y;
        }
      }
    }

    // Age & gentle orbital float on remaining orbs
    let writeIdx = 0;
    for (let i = 0; i < this.orbs.length; i++) {
      const orb = this.orbs[i];
      if (consumedOrbIds.has(orb.id)) continue;

      orb.age += dt;
      if (orb.maxAge > 0 && orb.age >= orb.maxAge) continue;

      orb.phase += dt * (orb.kind === 'loot' ? 4.4 : 2.3);
      orb.x = orb.baseX + Math.cos(orb.phase) * 2.2;
      orb.y = orb.baseY + Math.sin(orb.phase * 1.15) * 2.2;

      this.orbs[writeIdx++] = orb;
    }
    this.orbs.length = writeIdx;
  }

  private maintainAmbientOrbs(): void {
    let deficit = TARGET_AMBIENT_ORBS - this.orbs.length;
    const spawnBudget = Math.min(deficit, 12);
    for (let i = 0; i < spawnBudget; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * (ARENA_RADIUS - 150);
      const kind: OrbKind = Math.random() < 0.14 ? 'mega' : 'ambient';
      this.spawnOrb(Math.cos(a) * r, Math.sin(a) * r, kind);
    }
  }

  private updateBotRespawns(dt: number): void {
    let writeIdx = 0;
    for (let i = 0; i < this.pendingRespawns.length; i++) {
      const item = this.pendingRespawns[i];
      item.timer -= dt;
      if (item.timer <= 0) {
        this.spawnBot(item.slotIndex, this.phase === 'playing');
      } else {
        this.pendingRespawns[writeIdx++] = item;
      }
    }
    this.pendingRespawns.length = writeIdx;
  }

  // ---- Game Feel Helpers ----

  private addTrauma(amount: number): void {
    this.shakeTrauma = Math.min(1.0, this.shakeTrauma + Math.max(0, amount));
  }

  private triggerHitStop(durationSec: number, slowScale: number): void {
    if (durationSec <= 0) return;
    const until = performance.now() + durationSec * 1000;
    this.hitStopUntilMs = Math.max(this.hitStopUntilMs, until);
    this.hitStopScale = Math.min(this.hitStopScale, Math.max(0.04, slowScale));
  }

  private updateCameraShake(realDt: number): void {
    if (this.shakeTrauma <= 0) {
      this.shakeOffsetX = 0;
      this.shakeOffsetY = 0;
      return;
    }
    this.shakeTrauma = Math.max(0, this.shakeTrauma - 1.9 * realDt);
    const shake = this.shakeTrauma * this.shakeTrauma;
    this.shakePhase += realDt * 38;
    const maxPx = 15;
    this.shakeOffsetX = Math.sin(this.shakePhase * 1.7) * maxPx * shake;
    this.shakeOffsetY = Math.sin(this.shakePhase * 2.3) * maxPx * shake;
  }

  private spawnParticle(p: Omit<Particle, 'alpha' | 'life'>): void {
    if (this.particles.length > 260) return;
    this.particles.push({ ...p, alpha: 1, life: 0 });
  }

  private spawnCallout(x: number, y: number, text: string, color: string, scale = 1): void {
    if (this.callouts.length > 24) return;
    this.callouts.push({
      x,
      y,
      vy: -42,
      text,
      color,
      life: 0,
      maxLife: 0.95,
      scale,
    });
  }

  private updateEffects(realDt: number, simDt: number): void {
    // Particles
    let pWrite = 0;
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      p.life += simDt;
      if (p.life >= p.maxLife) continue;
      p.x += p.vx * simDt;
      p.y += p.vy * simDt;
      p.vx *= Math.pow(0.08, simDt);
      p.vy *= Math.pow(0.08, simDt);
      p.alpha = 1 - p.life / p.maxLife;
      this.particles[pWrite++] = p;
    }
    this.particles.length = pWrite;

    // Shockwaves
    let sWrite = 0;
    for (let i = 0; i < this.shockwaves.length; i++) {
      const sw = this.shockwaves[i];
      sw.life += realDt;
      if (sw.life >= sw.maxLife) continue;
      const t = sw.life / sw.maxLife;
      const eased = 1 - Math.pow(1 - t, 3);
      sw.radius = sw.maxRadius * eased;
      sw.alpha = (1 - t) * 0.9;
      sw.lineWidth = Math.max(1.2, 6 * (1 - t));
      this.shockwaves[sWrite++] = sw;
    }
    this.shockwaves.length = sWrite;

    // Floating score callouts
    let cWrite = 0;
    for (let i = 0; i < this.callouts.length; i++) {
      const c = this.callouts[i];
      c.life += realDt;
      if (c.life >= c.maxLife) continue;
      c.y += c.vy * realDt;
      c.vy *= Math.pow(0.22, realDt);
      this.callouts[cWrite++] = c;
    }
    this.callouts.length = cWrite;
  }

  private computeTargetZoom(serpent: Serpent): number {
    const mobileAdjust = this.layoutMode === 'mobile' ? 0.8 : 1.0;
    const sizeZoom = Math.max(0.58, 1.04 - Math.pow(Math.max(0, serpent.mass - 20), 0.42) * 0.036);
    const boostZoomOut = serpent.boostBlend * 0.055;
    return (sizeZoom - boostZoomOut) * mobileAdjust;
  }

  private updateCamera(realDt: number): void {
    const smooth = 1 - Math.exp(-8.5 * realDt);
    const zoomSmooth = 1 - Math.exp(-3.5 * realDt);

    if (this.phase === 'title') {
      // Gently glide over the live AI arena showcase
      const orbitX = Math.cos(this.simTime * 0.16) * 420;
      const orbitY = Math.sin(this.simTime * 0.13) * 320;
      this.camX += (orbitX - this.camX) * smooth * 0.35;
      this.camY += (orbitY - this.camY) * smooth * 0.35;
      const targetZ = this.layoutMode === 'mobile' ? 0.72 : 0.88;
      this.camZoom += (targetZ - this.camZoom) * zoomSmooth;
      this.dangerPulse = 0;
      return;
    }

    if (this.player && this.player.alive) {
      // Subtle 14px look-ahead keeps steering crisp while giving motion anticipation
      const lookX = this.player.x + Math.cos(this.player.angle) * 14;
      const lookY = this.player.y + Math.sin(this.player.angle) * 14;
      this.camX += (lookX - this.camX) * smooth;
      this.camY += (lookY - this.camY) * smooth;
      this.camZoom += (this.computeTargetZoom(this.player) - this.camZoom) * zoomSmooth;

      const distToWall = ARENA_RADIUS - Math.hypot(this.player.x, this.player.y);
      const targetDanger = distToWall < 420 ? Math.min(1, (420 - distToWall) / 300) : 0;
      this.dangerPulse += (targetDanger - this.dangerPulse) * Math.min(1, realDt * 6);
    } else {
      // Hold death view gently zooming out slightly
      const targetZ = (this.layoutMode === 'mobile' ? 0.68 : 0.82);
      this.camZoom += (targetZ - this.camZoom) * zoomSmooth * 0.5;
      this.dangerPulse = Math.max(0, this.dangerPulse - realDt * 2.5);
    }
  }

  // ---- Leaderboard & Snapshots ----

  private recomputeLeaderboard(): void {
    const alive = this.serpents.filter((s) => s.alive);
    alive.sort((a, b) => b.mass - a.mass);

    const entries: LeaderboardEntry[] = alive.map((s, idx) => ({
      id: s.id,
      rank: idx + 1,
      name: s.name,
      length: Math.floor(s.mass),
      isPlayer: s.isPlayer,
      color: s.palette.primary,
    }));

    this.cachedLeaderboard = entries.slice(0, 5);
    const pEntry = entries.find((e) => e.isPlayer);
    this.cachedPlayerRank = pEntry ? pEntry.rank : Math.max(1, alive.length + 1);
  }

  private getPlayerLength(): number {
    return this.player ? Math.floor(this.player.mass) : 0;
  }

  private emitHud(force: boolean): void {
    if (force) {
      this.recomputeLeaderboard();
    }
    const pEntry =
      this.cachedLeaderboard.find((e) => e.isPlayer) ??
      (this.player
        ? {
            id: this.player.id,
            rank: this.cachedPlayerRank,
            name: this.player.name,
            length: Math.floor(this.player.mass),
            isPlayer: true,
            color: this.player.palette.primary,
          }
        : null);

    this.callbacks.onHudUpdate({
      phase: this.phase,
      layoutMode: this.layoutMode,
      score: Math.floor(this.score),
      bestScore: Math.floor(this.bestScore),
      length: this.getPlayerLength(),
      kills: this.player?.kills ?? 0,
      rank: this.cachedPlayerRank,
      totalSerpents: Math.max(1, this.serpents.filter((s) => s.alive).length),
      boosting: Boolean(this.player?.alive && this.player.boosting),
      canBoost: Boolean(this.player?.alive && this.player.mass > MIN_BOOST_MASS),
      leaderboard: this.cachedLeaderboard,
      playerEntry: pEntry,
      deathReason: this.deathReason,
      pausedByHost: this.pausedByHost,
    });
  }

  public getDebugSnapshot(): GameDebugSnapshot {
    const p = this.player;
    const px = p ? p.x : 0;
    const py = p ? p.y : 0;

    let nearestDx = 0;
    let nearestDy = 0;
    let nearestDistSq = Infinity;

    for (let i = 0; i < this.orbs.length; i++) {
      const o = this.orbs[i];
      const dx = o.x - px;
      const dy = o.y - py;
      const dSq = dx * dx + dy * dy;
      if (dSq < nearestDistSq) {
        nearestDistSq = dSq;
        nearestDx = dx;
        nearestDy = dy;
      }
    }

    const botCount = this.serpents.filter((s) => !s.isPlayer && s.alive).length;

    return {
      phase: this.phase,
      score: Math.floor(this.score),
      bestScore: Math.floor(this.bestScore),
      length: this.getPlayerLength(),
      kills: p?.kills ?? 0,
      rank: this.cachedPlayerRank,
      boosting: Boolean(p?.alive && p.boosting),
      playerX: Math.round(px * 10) / 10,
      playerY: Math.round(py * 10) / 10,
      angle: Math.round((p?.angle ?? 0) * 1000) / 1000,
      botCount,
      orbCount: this.orbs.length,
      nearestOrbVector: {
        dx: Math.round(nearestDx * 10) / 10,
        dy: Math.round(nearestDy * 10) / 10,
      },
      pausedByHost: this.pausedByHost,
      layoutMode: this.layoutMode,
    };
  }

  // ---- High-DPI 2D Bioluminescent Cyber Hex Rendering ----

  private render(): void {
    const ctx = this.ctx;
    const w = this.viewWidth;
    const h = this.viewHeight;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. Deep midnight bioluminescent indigo background
    const bgGrad = ctx.createRadialGradient(w * 0.5, h * 0.5, 40, w * 0.5, h * 0.5, Math.max(w, h) * 0.78);
    bgGrad.addColorStop(0, '#0a1230');
    bgGrad.addColorStop(0.55, '#060a1c');
    bgGrad.addColorStop(1, '#030510');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Compute visible world bounds
    const halfWorldW = w / (2 * this.camZoom) + 120;
    const halfWorldH = h / (2 * this.camZoom) + 120;
    const minX = this.camX - halfWorldW;
    const maxX = this.camX + halfWorldW;
    const minY = this.camY - halfWorldH;
    const maxY = this.camY + halfWorldH;

    // 2. Transform into world space with camera shake offset
    ctx.save();
    ctx.translate(w * 0.5 + this.shakeOffsetX, h * 0.5 + this.shakeOffsetY);
    ctx.scale(this.camZoom, this.camZoom);
    ctx.translate(-this.camX, -this.camY);

    // 3. Ambient deep cyber starlight dust
    this.renderStars(ctx, minX, maxX, minY, maxY);

    // 4. Bioluminescent Hexagonal Arena Grid & Range Rings
    this.renderHexGrid(ctx, minX, maxX, minY, maxY);

    // 5. Crimson Danger Void & Glowing Outer Boundary Barrier
    this.renderBoundary(ctx);

    // 6. Radiant Energy Orbs (batched with additive bioluminescent sprite cache)
    this.renderOrbs(ctx, minX, maxX, minY, maxY);

    // 7. Shockwaves
    this.renderShockwaves(ctx);

    // 8. Luminous Multi-Segment Neon Serpents
    const leaderId = this.cachedLeaderboard[0]?.id ?? -1;
    // Draw bots first, then player on top for crisp visual clarity
    for (let i = 0; i < this.serpents.length; i++) {
      const s = this.serpents[i];
      if (!s.alive || s.isPlayer) continue;
      this.renderSerpent(ctx, s, s.id === leaderId, minX, maxX, minY, maxY);
    }
    if (this.player && this.player.alive) {
      this.renderSerpent(ctx, this.player, this.player.id === leaderId, minX, maxX, minY, maxY);
    }

    // 9. Additive Neon Particles
    this.renderParticles(ctx);

    // 10. Floating Score & Kill Callouts
    this.renderCallouts(ctx);

    ctx.restore();

    // 11. Subtle Crimson Edge Danger Vignette when approaching the outer barrier
    if (this.dangerPulse > 0.02) {
      const edgeGrad = ctx.createRadialGradient(
        w * 0.5,
        h * 0.5,
        Math.min(w, h) * 0.34,
        w * 0.5,
        h * 0.5,
        Math.max(w, h) * 0.72,
      );
      const pulseAlpha = this.dangerPulse * (0.22 + Math.sin(this.simTime * 8) * 0.06);
      edgeGrad.addColorStop(0, 'rgba(255, 23, 68, 0)');
      edgeGrad.addColorStop(1, `rgba(255, 23, 68, ${pulseAlpha.toFixed(3)})`);
      ctx.fillStyle = edgeGrad;
      ctx.fillRect(0, 0, w, h);
    }

    // 12. Subtle Floating Direction Ring on Touch
    if (this.touchRing.alpha > 0.01) {
      this.renderTouchDirectionRing(ctx);
    }

    ctx.restore();
  }

  private renderStars(
    ctx: CanvasRenderingContext2D,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
  ): void {
    for (let i = 0; i < this.stars.length; i++) {
      const st = this.stars[i];
      if (st.x < minX || st.x > maxX || st.y < minY || st.y > maxY) continue;
      const tw = 0.65 + 0.35 * Math.sin(this.simTime * 1.6 + st.phase);
      ctx.globalAlpha = st.alpha * tw;
      ctx.fillStyle = st.color;
      ctx.beginPath();
      ctx.arc(st.x, st.y, st.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  private renderHexGrid(
    ctx: CanvasRenderingContext2D,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
  ): void {
    const r = HEX_SIZE;
    const dx = Math.sqrt(3) * r; // horizontal spacing between hex centers
    const dy = 1.5 * r; // vertical row spacing

    const colStart = Math.floor(minX / dx) - 1;
    const colEnd = Math.ceil(maxX / dx) + 1;
    const rowStart = Math.floor(minY / dy) - 1;
    const rowEnd = Math.ceil(maxY / dy) + 1;

    // Subtle concentric range rings inside the arena
    ctx.strokeStyle = 'rgba(56, 148, 255, 0.09)';
    ctx.lineWidth = 1.5;
    for (const ringR of [680, 1420]) {
      ctx.beginPath();
      ctx.arc(0, 0, ringR, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Clip hex grid cleanly to the circular arena
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, ARENA_RADIUS, 0, Math.PI * 2);
    ctx.clip();

    // Subtle arena interior bioluminescent core glow
    const arenaCore = ctx.createRadialGradient(0, 0, 80, 0, 0, ARENA_RADIUS);
    arenaCore.addColorStop(0, 'rgba(18, 44, 108, 0.22)');
    arenaCore.addColorStop(0.68, 'rgba(9, 18, 48, 0.08)');
    arenaCore.addColorStop(1, 'rgba(255, 23, 68, 0.14)');
    ctx.fillStyle = arenaCore;
    ctx.fillRect(minX, minY, maxX - minX, maxY - minY);

    // Batch hex edges into a single crisp path
    ctx.beginPath();
    const cos30 = Math.sqrt(3) * 0.5;
    const hr = r * 0.96;

    for (let row = rowStart; row <= rowEnd; row++) {
      const cy = row * dy;
      const xOffset = (row & 1) !== 0 ? dx * 0.5 : 0;
      for (let col = colStart; col <= colEnd; col++) {
        const cx = col * dx + xOffset;
        if (cx * cx + cy * cy > (ARENA_RADIUS + r * 2) * (ARENA_RADIUS + r * 2)) continue;

        ctx.moveTo(cx, cy - hr);
        ctx.lineTo(cx + hr * cos30, cy - hr * 0.5);
        ctx.lineTo(cx + hr * cos30, cy + hr * 0.5);
        ctx.lineTo(cx, cy + hr);
        ctx.lineTo(cx - hr * cos30, cy + hr * 0.5);
        ctx.lineTo(cx - hr * cos30, cy - hr * 0.5);
        ctx.closePath();
      }
    }

    ctx.strokeStyle = 'rgba(66, 152, 255, 0.125)';
    ctx.lineWidth = 1.25;
    ctx.stroke();

    // Subtle bioluminescent hex center nodes
    ctx.fillStyle = 'rgba(0, 229, 255, 0.12)';
    for (let row = rowStart; row <= rowEnd; row += 2) {
      const cy = row * dy;
      const xOffset = (row & 1) !== 0 ? dx * 0.5 : 0;
      for (let col = colStart; col <= colEnd; col += 2) {
        const cx = col * dx + xOffset;
        if (cx * cx + cy * cy > (ARENA_RADIUS - 30) * (ARENA_RADIUS - 30)) continue;
        ctx.fillRect(cx - 1.5, cy - 1.5, 3, 3);
      }
    }

    ctx.restore();
  }

  private renderBoundary(ctx: CanvasRenderingContext2D): void {
    // Dark crimson danger void outside the arena barrier
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, ARENA_RADIUS + 1800, 0, Math.PI * 2);
    ctx.arc(0, 0, ARENA_RADIUS, 0, Math.PI * 2, true);
    ctx.fillStyle = 'rgba(42, 4, 16, 0.72)';
    ctx.fill();

    // Multi-layered pulsing crimson neon barrier
    const pulse = 0.84 + 0.16 * Math.sin(this.simTime * 4.2);

    ctx.globalCompositeOperation = 'lighter';
    ctx.beginPath();
    ctx.arc(0, 0, ARENA_RADIUS, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(255, 20, 68, ${(0.28 * pulse).toFixed(3)})`;
    ctx.lineWidth = 34;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, ARENA_RADIUS, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(255, 42, 92, ${(0.72 * pulse).toFixed(3)})`;
    ctx.lineWidth = 10;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, ARENA_RADIUS, 0, Math.PI * 2);
    ctx.strokeStyle = '#ffd1dc';
    ctx.lineWidth = 2.6;
    ctx.stroke();

    // Rotating perimeter cyber energy ticks
    ctx.lineWidth = 3;
    ctx.strokeStyle = `rgba(255, 92, 130, ${(0.55 * pulse).toFixed(3)})`;
    const tickCount = 72;
    const rot = this.simTime * 0.04;
    ctx.beginPath();
    for (let i = 0; i < tickCount; i++) {
      const a = (i / tickCount) * Math.PI * 2 + rot;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      ctx.moveTo(ca * (ARENA_RADIUS + 14), sa * (ARENA_RADIUS + 14));
      ctx.lineTo(ca * (ARENA_RADIUS + 34), sa * (ARENA_RADIUS + 34));
    }
    ctx.stroke();

    ctx.restore();
  }

  private renderOrbs(
    ctx: CanvasRenderingContext2D,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
  ): void {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';

    for (let i = 0; i < this.orbs.length; i++) {
      const orb = this.orbs[i];
      if (orb.x < minX || orb.x > maxX || orb.y < minY || orb.y > maxY) continue;

      const pulse = 1 + Math.sin(orb.phase * 1.4) * (orb.kind === 'loot' ? 0.2 : 0.12);
      const drawRadius = orb.radius * 2.55 * pulse;
      const sprite = this.glowCache.getOrbSprite(orb.color, orb.glow);

      if (orb.maxAge > 0 && orb.age > orb.maxAge - 3) {
        ctx.globalAlpha = Math.max(0.15, (orb.maxAge - orb.age) / 3);
      } else {
        ctx.globalAlpha = orb.kind === 'loot' ? 1.0 : 0.92;
      }

      ctx.drawImage(sprite, orb.x - drawRadius, orb.y - drawRadius, drawRadius * 2, drawRadius * 2);
    }

    ctx.restore();
  }

  private renderSerpent(
    ctx: CanvasRenderingContext2D,
    s: Serpent,
    isLeader: boolean,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
  ): void {
    const segs = s.segments;
    if (segs.length === 0) return;

    // Quick visibility check against camera bounds
    let anyVisible = false;
    const pad = s.radius * 3;
    for (let i = 0; i < segs.length; i += 3) {
      const pt = segs[i];
      if (pt.x >= minX - pad && pt.x <= maxX + pad && pt.y >= minY - pad && pt.y <= maxY + pad) {
        anyVisible = true;
        break;
      }
    }
    if (!anyVisible) {
      const h = segs[0];
      if (h.x < minX - pad || h.x > maxX + pad || h.y < minY - pad || h.y > maxY + pad) {
        return;
      }
    }

    const pal = s.palette;
    const glowSprite = this.glowCache.getSoftGlow(s.boosting ? pal.boostFire : pal.glow);

    // Pass 1: Soft additive bioluminescent outer aura along the spine
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const auraBaseAlpha = 0.28 + s.boostBlend * 0.34;
    const auraRadius = s.radius * (2.25 + s.boostBlend * 0.72);
    for (let i = segs.length - 1; i >= 0; i -= 2) {
      const pt = segs[i];
      if (pt.x < minX - pad || pt.x > maxX + pad || pt.y < minY - pad || pt.y > maxY + pad) continue;
      const tailScale = i > segs.length - 6 ? 0.55 + ((segs.length - i) / 6) * 0.45 : 1;
      const wave = s.boostBlend > 0.05 ? 0.72 + 0.28 * Math.sin(s.pulsePhase * 1.4 - i * 0.55) : 1;
      ctx.globalAlpha = auraBaseAlpha * wave * tailScale;
      const ar = auraRadius * tailScale;
      ctx.drawImage(glowSprite, pt.x - ar, pt.y - ar, ar * 2, ar * 2);
    }
    ctx.restore();

    // Pass 2: Sculpted overlapping luminous body segments (tail to head)
    for (let i = segs.length - 1; i >= 1; i--) {
      const pt = segs[i];
      if (pt.x < minX - pad || pt.x > maxX + pad || pt.y < minY - pad || pt.y > maxY + pad) continue;

      const tailT = i > segs.length - 7 ? Math.max(0.42, (segs.length - i) / 7) : 1;
      const r = s.radius * tailT;

      // Alternating bioluminescent body bands & boost pulse wave
      const stripeWave = Math.sin(i * 0.85 - s.pulsePhase * 0.75);
      const isStripeBand = i % 3 === 0;
      const boostSurge =
        s.boostBlend > 0.08
          ? Math.max(0, Math.sin(i * 0.55 - s.pulsePhase * 1.8)) * s.boostBlend
          : 0;

      // Outer rim
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fillStyle = isStripeBand ? pal.primary : pal.secondary;
      ctx.fill();

      // Inner glowing spine core
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r * (isStripeBand ? 0.68 : 0.54), 0, Math.PI * 2);
      ctx.fillStyle = boostSurge > 0.55 ? pal.core : isStripeBand ? pal.stripe : pal.primary;
      ctx.fill();

      // Dorsal spine chevron highlight on every 2nd segment
      if (i % 2 === 0 && i < segs.length - 2) {
        const prev = segs[i - 1];
        const segAngle = Math.atan2(prev.y - pt.y, prev.x - pt.x);
        ctx.save();
        ctx.translate(pt.x, pt.y);
        ctx.rotate(segAngle);
        ctx.beginPath();
        ctx.moveTo(r * 0.42, 0);
        ctx.lineTo(-r * 0.22, -r * 0.36);
        ctx.lineTo(-r * 0.05, 0);
        ctx.lineTo(-r * 0.22, r * 0.36);
        ctx.closePath();
        ctx.fillStyle = pal.core;
        ctx.globalAlpha = 0.42 + (stripeWave * 0.16 + 0.16) + boostSurge * 0.35;
        ctx.fill();
        ctx.restore();
      }
    }

    // Pass 3: Sculpted Head with squash-stretch mouth pop & directional glowing eyes
    const head = segs[0];
    ctx.save();
    ctx.translate(head.x, head.y);
    ctx.rotate(s.angle);

    const popScaleX = 1 + s.mouthPop * 0.16;
    const popScaleY = 1 - s.mouthPop * 0.09;
    ctx.scale(popScaleX, popScaleY);

    const hr = s.radius * 1.1;

    // Head body ellipse
    ctx.beginPath();
    ctx.ellipse(hr * 0.08, 0, hr * 1.12, hr * 0.96, 0, 0, Math.PI * 2);
    ctx.fillStyle = pal.primary;
    ctx.fill();

    // Bright dorsal crest on head
    ctx.beginPath();
    ctx.ellipse(hr * 0.06, 0, hr * 0.78, hr * 0.56, 0, 0, Math.PI * 2);
    ctx.fillStyle = s.boosting ? pal.core : pal.stripe;
    ctx.globalAlpha = 0.85;
    ctx.fill();
    ctx.globalAlpha = 1;

    // Directional glowing eyes (tracking steering turn!)
    const lookDelta = Math.max(-0.6, Math.min(0.6, normalizeAngle(s.targetAngle - s.angle)));
    const eyeX = hr * 0.38;
    const eyeY = hr * 0.44;
    const eyeR = hr * 0.3;
    const pupilOffsetX = Math.cos(lookDelta) * eyeR * 0.36;
    const pupilOffsetY = Math.sin(lookDelta) * eyeR * 0.36;

    for (const side of [-1, 1]) {
      const ey = side * eyeY;
      // Glowing eye sclera
      ctx.beginPath();
      ctx.arc(eyeX, ey, eyeR, 0, Math.PI * 2);
      ctx.fillStyle = pal.eyeGlow;
      ctx.fill();

      // Expressive dark cyber pupil looking into the turn
      ctx.beginPath();
      ctx.arc(eyeX + pupilOffsetX, ey + pupilOffsetY, eyeR * 0.52, 0, Math.PI * 2);
      ctx.fillStyle = '#070b1a';
      ctx.fill();

      // Specular glint
      ctx.beginPath();
      ctx.arc(eyeX + pupilOffsetX * 0.4 - eyeR * 0.18, ey + pupilOffsetY * 0.4 - eyeR * 0.18, eyeR * 0.22, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
    }

    ctx.restore();

    // Pass 4: Spawn Shield Shimmer Halo (for player safety visual during first 3s)
    if (s.spawnShieldTimer > 0 && s.isPlayer) {
      const shieldAlpha = Math.min(0.75, s.spawnShieldTimer * 0.45) * (0.7 + 0.3 * Math.sin(this.simTime * 10));
      ctx.save();
      ctx.beginPath();
      ctx.arc(head.x, head.y, s.radius * 1.95, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(112, 248, 255, ${shieldAlpha.toFixed(3)})`;
      ctx.lineWidth = 2.4;
      ctx.setLineDash([7, 5]);
      ctx.stroke();
      ctx.restore();
    }

    // Pass 5: Subtle Callsign Tag & Leader Crown
    const labelY = head.y - s.radius * 1.65 - 6;
    if (isLeader) {
      ctx.save();
      ctx.translate(head.x, labelY - 12);
      ctx.fillStyle = '#ffd12a';
      ctx.beginPath();
      ctx.moveTo(-7, 4);
      ctx.lineTo(-8, -4);
      ctx.lineTo(-3, 0);
      ctx.lineTo(0, -6);
      ctx.lineTo(3, 0);
      ctx.lineTo(8, -4);
      ctx.lineTo(7, 4);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    if (!s.isPlayer) {
      ctx.save();
      ctx.font = '700 11px ui-sans-serif, system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(5, 8, 22, 0.72)';
      const tw = ctx.measureText(s.name).width + 10;
      ctx.beginPath();
      ctx.roundRect(head.x - tw * 0.5, labelY - 8, tw, 16, 8);
      ctx.fill();
      ctx.fillStyle = pal.core;
      ctx.fillText(s.name, head.x, labelY);
      ctx.restore();
    }
  }

  private renderShockwaves(ctx: CanvasRenderingContext2D): void {
    if (this.shockwaves.length === 0) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < this.shockwaves.length; i++) {
      const sw = this.shockwaves[i];
      ctx.globalAlpha = sw.alpha;
      ctx.strokeStyle = sw.color;
      ctx.lineWidth = sw.lineWidth;
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, sw.radius, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  private renderParticles(ctx: CanvasRenderingContext2D): void {
    if (this.particles.length === 0) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      ctx.globalAlpha = p.alpha;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private renderCallouts(ctx: CanvasRenderingContext2D): void {
    if (this.callouts.length === 0) return;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < this.callouts.length; i++) {
      const c = this.callouts[i];
      const t = c.life / c.maxLife;
      const alpha = t < 0.2 ? t / 0.2 : 1 - (t - 0.2) / 0.8;
      const pop = t < 0.16 ? 0.8 + (t / 0.16) * 0.35 : 1.0;
      ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      ctx.font = `800 ${Math.round(14 * c.scale * pop)}px ui-sans-serif, system-ui, -apple-system, sans-serif`;
      ctx.fillStyle = 'rgba(4, 7, 18, 0.8)';
      ctx.fillText(c.text, c.x + 1, c.y + 1.5);
      ctx.fillStyle = c.color;
      ctx.fillText(c.text, c.x, c.y);
    }
    ctx.restore();
  }

  private renderTouchDirectionRing(ctx: CanvasRenderingContext2D): void {
    const tr = this.touchRing;
    const maxR = 46;
    const dx = tr.currentX - tr.originX;
    const dy = tr.currentY - tr.originY;
    const dist = Math.hypot(dx, dy);
    const clampedDist = Math.min(maxR, dist);
    const angle = dist > 2 ? Math.atan2(dy, dx) : this.player?.angle ?? 0;
    const knobX = tr.originX + Math.cos(angle) * clampedDist;
    const knobY = tr.originY + Math.sin(angle) * clampedDist;

    ctx.save();
    ctx.globalAlpha = tr.alpha * 0.82;

    // Outer translucent direction ring
    ctx.beginPath();
    ctx.arc(tr.originX, tr.originY, maxR, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0, 229, 255, 0.08)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(0, 240, 255, 0.55)';
    ctx.stroke();

    // Directional vector guide line
    ctx.beginPath();
    ctx.moveTo(tr.originX, tr.originY);
    ctx.lineTo(knobX, knobY);
    ctx.strokeStyle = 'rgba(168, 255, 255, 0.72)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Glowing thumb knob
    ctx.beginPath();
    ctx.arc(knobX, knobY, 13, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0, 240, 255, 0.85)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(knobX, knobY, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();

    ctx.restore();
  }

  // ---- Crisp Circular Minimap Renderer ----

  private renderMinimap(): void {
    const ctx = this.minimapCtx;
    const size = this.minimapCanvas.width / this.dpr;
    const half = size * 0.5;
    const pad = 6;
    const mapR = half - pad;
    const worldToMap = mapR / ARENA_RADIUS;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    // Translucent dark-indigo radar disk
    ctx.beginPath();
    ctx.arc(half, half, mapR, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(6, 11, 28, 0.82)';
    ctx.fill();

    // Subtle radar crosshair & inner ring
    ctx.strokeStyle = 'rgba(64, 152, 255, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(half, half, mapR * 0.5, 0, Math.PI * 2);
    ctx.moveTo(half - mapR + 3, half);
    ctx.lineTo(half + mapR - 3, half);
    ctx.moveTo(half, half - mapR + 3);
    ctx.lineTo(half, half + mapR - 3);
    ctx.stroke();

    // Glowing crimson outer boundary ring
    ctx.beginPath();
    ctx.arc(half, half, mapR, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 42, 92, 0.88)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Rival blips (subtle neon dots; #1 leader gets a gold highlight)
    const leaderId = this.cachedLeaderboard[0]?.id ?? -1;
    for (let i = 0; i < this.serpents.length; i++) {
      const s = this.serpents[i];
      if (!s.alive || s.isPlayer) continue;
      const mx = half + s.x * worldToMap;
      const my = half + s.y * worldToMap;
      ctx.beginPath();
      ctx.arc(mx, my, s.id === leaderId ? 3.0 : 2.1, 0, Math.PI * 2);
      ctx.fillStyle = s.id === leaderId ? '#ffd12a' : 'rgba(180, 210, 255, 0.62)';
      ctx.fill();
    }

    // Crisp glowing cyan player dot + subtle directional indicator
    if (this.player && this.player.alive) {
      const px = half + this.player.x * worldToMap;
      const py = half + this.player.y * worldToMap;
      const pulse = 5.5 + Math.sin(this.simTime * 7) * 1.4;

      ctx.beginPath();
      ctx.arc(px, py, pulse, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0, 240, 255, 0.28)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(px, py, 3.4, 0, Math.PI * 2);
      ctx.fillStyle = '#00f0ff';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(px, py, 1.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
    }

    ctx.restore();
  }
}
