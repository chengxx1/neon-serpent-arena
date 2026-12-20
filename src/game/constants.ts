import type { SerpentPalette } from './types';

export const ARENA_RADIUS = 2200;
export const HEX_SIZE = 76;

export const BOT_COUNT = 10;
export const TARGET_AMBIENT_ORBS = 360;
export const MAX_TOTAL_ORBS = 680;

export const PLAYER_START_MASS = 24;
export const MIN_BOOST_MASS = 16;
export const PLAYER_SPAWN_SHIELD_SEC = 3.0;
export const BOT_SPAWN_BUFFER_FROM_PLAYER = 640;

export const BASE_SPEED = 196;
export const BOOST_SPEED = 342;
export const BOOST_MASS_COST_PER_SEC = 4.2;
export const BOOST_TRAIL_DROP_INTERVAL = 0.24;

export const BASE_TURN_RATE = 4.7; // rad/s
export const SEGMENT_SPACING_RATIO = 0.56;
export const MAX_VISUAL_SEGMENTS = 148;
export const MIN_VISUAL_SEGMENTS = 12;

export const KILL_BONUS_SCORE = 150;
export const SCORE_PER_ORB_VALUE = 10;

export const PLAYER_PALETTE: SerpentPalette = {
  name: 'YOU',
  primary: '#00f0ff',
  secondary: '#0095ff',
  stripe: '#a8ffff',
  core: '#e8ffff',
  glow: '#00e5ff',
  eyeGlow: '#ffffff',
  boostFire: '#38f9ff',
};

export const BOT_CALLSIGNS: readonly string[] = [
  'NOVA',
  'VIPER',
  'LUX',
  'APEX',
  'ORION',
  'ECHO',
  'FLUX',
  'PULSE',
  'ZETA',
  'KRYO',
] as const;

export const BOT_PALETTES: readonly SerpentPalette[] = [
  {
    name: 'NOVA',
    primary: '#ff2e93',
    secondary: '#b3126b',
    stripe: '#ff9ad0',
    core: '#ffe3f3',
    glow: '#ff2e93',
    eyeGlow: '#ffd4ec',
    boostFire: '#ff66b5',
  },
  {
    name: 'VIPER',
    primary: '#22ff88',
    secondary: '#00a859',
    stripe: '#a8ffcf',
    core: '#e6fff2',
    glow: '#22ff88',
    eyeGlow: '#d7ffea',
    boostFire: '#6effb0',
  },
  {
    name: 'LUX',
    primary: '#ffd12a',
    secondary: '#f58200',
    stripe: '#fff1a6',
    core: '#fffbe0',
    glow: '#ffc400',
    eyeGlow: '#fff4c2',
    boostFire: '#ffe066',
  },
  {
    name: 'APEX',
    primary: '#ff5e2b',
    secondary: '#c42100',
    stripe: '#ffb899',
    core: '#ffece3',
    glow: '#ff5226',
    eyeGlow: '#ffd6c7',
    boostFire: '#ff8a4d',
  },
  {
    name: 'ORION',
    primary: '#9d5cff',
    secondary: '#591cd4',
    stripe: '#d4b8ff',
    core: '#f3ebff',
    glow: '#9d5cff',
    eyeGlow: '#e8dbff',
    boostFire: '#c299ff',
  },
  {
    name: 'ECHO',
    primary: '#00e5b8',
    secondary: '#008c7a',
    stripe: '#9effeb',
    core: '#e0fff9',
    glow: '#00e5b8',
    eyeGlow: '#c9fff4',
    boostFire: '#57ffe0',
  },
  {
    name: 'FLUX',
    primary: '#ff42d6',
    secondary: '#9c109e',
    stripe: '#ffb3f0',
    core: '#ffe8fa',
    glow: '#ff42d6',
    eyeGlow: '#ffd6f7',
    boostFire: '#ff85e6',
  },
  {
    name: 'PULSE',
    primary: '#4d94ff',
    secondary: '#1d4ed8',
    stripe: '#b3d1ff',
    core: '#e8f1ff',
    glow: '#4d94ff',
    eyeGlow: '#d6e7ff',
    boostFire: '#82b6ff',
  },
  {
    name: 'ZETA',
    primary: '#c3ff29',
    secondary: '#6ea800',
    stripe: '#e8ffa6',
    core: '#f7ffe0',
    glow: '#b4ff1a',
    eyeGlow: '#ecffbd',
    boostFire: '#d9ff70',
  },
  {
    name: 'KRYO',
    primary: '#66f3ff',
    secondary: '#2677b8',
    stripe: '#ccfaff',
    core: '#f0feff',
    glow: '#5ce8ff',
    eyeGlow: '#e3fcff',
    boostFire: '#99f7ff',
  },
] as const;

export const ORB_COLORS: readonly { color: string; glow: string }[] = [
  { color: '#4df8ff', glow: '#00e5ff' }, // Cyber cyan
  { color: '#ff5eb8', glow: '#ff1f96' }, // Neon magenta
  { color: '#6eff9e', glow: '#15e66d' }, // Bio mint
  { color: '#ffe159', glow: '#ffb800' }, // Solar gold
  { color: '#b480ff', glow: '#8a3dff' }, // Electric violet
  { color: '#ff8559', glow: '#ff491a' }, // Plasma coral
  { color: '#78b7ff', glow: '#2b7fff' }, // Azure pulse
] as const;
