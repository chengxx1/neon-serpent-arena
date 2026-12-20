export type GamePhase = 'title' | 'playing' | 'paused' | 'gameover';
export type LayoutMode = 'desktop' | 'mobile';

export interface Vec2 {
  x: number;
  y: number;
}

export interface SerpentPalette {
  name: string;
  primary: string;
  secondary: string;
  stripe: string;
  core: string;
  glow: string;
  eyeGlow: string;
  boostFire: string;
}

export interface PathSample {
  x: number;
  y: number;
}

export interface BotBrain {
  personality: 'forager' | 'hunter' | 'flanker';
  wanderAngle: number;
  wanderTimer: number;
  boostCooldown: number;
  boostDuration: number;
  targetOrbId: number | null;
  rethinkTimer: number;
}

export interface Serpent {
  id: number;
  name: string;
  isPlayer: boolean;
  alive: boolean;
  palette: SerpentPalette;

  // Position & kinematics
  x: number;
  y: number;
  angle: number;
  targetAngle: number;
  speed: number;
  boosting: boolean;
  boostBlend: number; // 0..1 smooth visual ramp

  // Growth & scoring
  mass: number;
  radius: number;
  kills: number;

  // Smooth spine geometry
  segments: Vec2[];
  path: PathSample[];

  // Trail shedding & combat timers
  boostShedAccum: number;
  spawnShieldTimer: number;
  mouthPop: number; // 0..1 squash/stretch pop on orb pickup
  pulsePhase: number;

  // AI state (null for player)
  brain: BotBrain | null;
}

export type OrbKind = 'ambient' | 'mega' | 'loot' | 'trail';

export interface EnergyOrb {
  id: number;
  x: number;
  y: number;
  baseX: number;
  baseY: number;
  vx: number;
  vy: number;
  value: number; // mass value
  scoreValue: number; // score awarded to player
  radius: number;
  colorIndex: number;
  color: string;
  glow: string;
  kind: OrbKind;
  phase: number;
  age: number;
  maxAge: number; // 0 = persistent
  magnetTargetId: number | null;
}

export interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  color: string;
  alpha: number;
  life: number;
  maxLife: number;
  additive: boolean;
}

export interface Shockwave {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  color: string;
  alpha: number;
  lineWidth: number;
  life: number;
  maxLife: number;
}

export interface FloatingCallout {
  x: number;
  y: number;
  vy: number;
  text: string;
  color: string;
  life: number;
  maxLife: number;
  scale: number;
}

export interface LeaderboardEntry {
  id: number;
  rank: number;
  name: string;
  length: number;
  isPlayer: boolean;
  color: string;
}

export interface HudSnapshot {
  phase: GamePhase;
  layoutMode: LayoutMode;
  score: number;
  bestScore: number;
  length: number;
  kills: number;
  rank: number;
  totalSerpents: number;
  boosting: boolean;
  canBoost: boolean;
  leaderboard: LeaderboardEntry[];
  playerEntry: LeaderboardEntry | null;
  deathReason: string;
  pausedByHost: boolean;
}

export interface GameDebugSnapshot {
  phase: GamePhase;
  score: number;
  bestScore: number;
  length: number;
  kills: number;
  rank: number;
  boosting: boolean;
  playerX: number;
  playerY: number;
  angle: number;
  botCount: number;
  orbCount: number;
  nearestOrbVector: { dx: number; dy: number };
  pausedByHost: boolean;
  layoutMode: LayoutMode;
}

export interface TouchRingState {
  active: boolean;
  pointerId: number | null;
  originX: number;
  originY: number;
  currentX: number;
  currentY: number;
  alpha: number;
}
