import {
  BASE_SPEED,
  BASE_TURN_RATE,
  BOOST_MASS_COST_PER_SEC,
  BOOST_SPEED,
  BOOST_TRAIL_DROP_INTERVAL,
  MAX_VISUAL_SEGMENTS,
  MIN_BOOST_MASS,
  MIN_VISUAL_SEGMENTS,
  SEGMENT_SPACING_RATIO,
} from './constants';
import type { BotBrain, Serpent, SerpentPalette, Vec2 } from './types';

export function normalizeAngle(a: number): number {
  let r = a % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
}

export function distanceSq(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

export function computeSerpentRadius(mass: number): number {
  return Math.min(28, Math.max(12.5, 10.6 + Math.pow(Math.max(10, mass), 0.34) * 1.95));
}

export function computeSegmentCount(mass: number): number {
  return Math.min(
    MAX_VISUAL_SEGMENTS,
    Math.max(MIN_VISUAL_SEGMENTS, Math.floor(8 + Math.pow(Math.max(10, mass), 0.72) * 1.55)),
  );
}

export function createSerpent(params: {
  id: number;
  name: string;
  isPlayer: boolean;
  palette: SerpentPalette;
  x: number;
  y: number;
  angle: number;
  mass: number;
  spawnShieldTimer: number;
  brain: BotBrain | null;
}): Serpent {
  const radius = computeSerpentRadius(params.mass);
  const segCount = computeSegmentCount(params.mass);
  const spacing = radius * SEGMENT_SPACING_RATIO;

  const segments: Vec2[] = [];
  const path: Vec2[] = [];

  const backX = -Math.cos(params.angle);
  const backY = -Math.sin(params.angle);

  // Build dense initial spine path behind the head
  const totalLen = (segCount + 2) * spacing;
  const pathStep = 4;
  const numSamples = Math.ceil(totalLen / pathStep) + 4;
  for (let i = 0; i < numSamples; i++) {
    path.push({
      x: params.x + backX * i * pathStep,
      y: params.y + backY * i * pathStep,
    });
  }

  for (let i = 0; i < segCount; i++) {
    segments.push({
      x: params.x + backX * i * spacing,
      y: params.y + backY * i * spacing,
    });
  }

  return {
    id: params.id,
    name: params.name,
    isPlayer: params.isPlayer,
    alive: true,
    palette: params.palette,
    x: params.x,
    y: params.y,
    angle: params.angle,
    targetAngle: params.angle,
    speed: BASE_SPEED,
    boosting: false,
    boostBlend: 0,
    mass: params.mass,
    radius,
    kills: 0,
    segments,
    path,
    boostShedAccum: 0,
    spawnShieldTimer: params.spawnShieldTimer,
    mouthPop: 0,
    pulsePhase: Math.random() * Math.PI * 2,
    brain: params.brain,
  };
}

export interface StepSerpentResult {
  shedTrailOrbAt: Vec2 | null;
}

/**
 * Advances a serpent along its smooth turning kinematics, updates its
 * interpolated path spine, and handles boost mass consumption & trail orb drops.
 */
export function stepSerpent(
  serpent: Serpent,
  dt: number,
  wantsBoost: boolean,
): StepSerpentResult {
  let shedTrailOrbAt: Vec2 | null = null;

  if (!serpent.alive) {
    return { shedTrailOrbAt };
  }

  if (serpent.spawnShieldTimer > 0) {
    serpent.spawnShieldTimer = Math.max(0, serpent.spawnShieldTimer - dt);
  }
  if (serpent.mouthPop > 0) {
    serpent.mouthPop = Math.max(0, serpent.mouthPop - dt * 5.2);
  }

  const canBoost = serpent.mass > MIN_BOOST_MASS;
  serpent.boosting = wantsBoost && canBoost;

  const targetBlend = serpent.boosting ? 1 : 0;
  serpent.boostBlend += (targetBlend - serpent.boostBlend) * Math.min(1, dt * 10);

  if (serpent.boosting) {
    serpent.mass = Math.max(MIN_BOOST_MASS, serpent.mass - BOOST_MASS_COST_PER_SEC * dt);
    serpent.boostShedAccum += dt;
    if (serpent.boostShedAccum >= BOOST_TRAIL_DROP_INTERVAL) {
      serpent.boostShedAccum -= BOOST_TRAIL_DROP_INTERVAL;
      const tail = serpent.segments[serpent.segments.length - 1] ?? { x: serpent.x, y: serpent.y };
      shedTrailOrbAt = {
        x: tail.x + (Math.random() - 0.5) * 10,
        y: tail.y + (Math.random() - 0.5) * 10,
      };
    }
  } else {
    serpent.boostShedAccum = Math.min(serpent.boostShedAccum, BOOST_TRAIL_DROP_INTERVAL * 0.5);
  }

  // Smoothly scale radius & turn rate with size (bigger serpents turn slightly wider)
  const targetRadius = computeSerpentRadius(serpent.mass);
  serpent.radius += (targetRadius - serpent.radius) * Math.min(1, dt * 6);

  const sizeTurnFactor = Math.max(0.58, 1.0 - (serpent.radius - 13) * 0.022);
  const boostTurnFactor = serpent.boosting ? 0.88 : 1.0;
  const maxTurn = BASE_TURN_RATE * sizeTurnFactor * boostTurnFactor * dt;

  let diff = normalizeAngle(serpent.targetAngle - serpent.angle);
  // Prevent exact PI deadlock oscillation
  if (Math.abs(Math.abs(diff) - Math.PI) < 0.002) {
    diff = Math.PI - 0.003;
  }
  if (Math.abs(diff) <= maxTurn) {
    serpent.angle = serpent.targetAngle;
  } else {
    serpent.angle = normalizeAngle(serpent.angle + Math.sign(diff) * maxTurn);
  }

  const targetSpeed = BASE_SPEED + (BOOST_SPEED - BASE_SPEED) * serpent.boostBlend;
  serpent.speed += (targetSpeed - serpent.speed) * Math.min(1, dt * 9);

  const stepDist = serpent.speed * dt;
  serpent.x += Math.cos(serpent.angle) * stepDist;
  serpent.y += Math.sin(serpent.angle) * stepDist;
  serpent.pulsePhase += dt * (serpent.boosting ? 11.5 : 4.2);

  // Record head sample at front of spine history if moved enough
  const path = serpent.path;
  if (path.length === 0) {
    path.push({ x: serpent.x, y: serpent.y });
  } else {
    const dx = serpent.x - path[0].x;
    const dy = serpent.y - path[0].y;
    const dist = Math.hypot(dx, dy);
    if (dist >= 2.2) {
      path.unshift({ x: serpent.x, y: serpent.y });
    } else {
      path[0].x = serpent.x;
      path[0].y = serpent.y;
    }
  }

  // Resample body segments along exact curved path history
  const segCount = computeSegmentCount(serpent.mass);
  const spacing = serpent.radius * SEGMENT_SPACING_RATIO;
  const segments = serpent.segments;

  if (segments.length === 0) {
    segments.push({ x: serpent.x, y: serpent.y });
  } else {
    segments[0].x = serpent.x;
    segments[0].y = serpent.y;
  }

  let pathIdx = 0;
  let pathSubDist = 0;

  for (let s = 1; s < segCount; s++) {
    let remaining = spacing;
    let sx = path[path.length - 1].x;
    let sy = path[path.length - 1].y;

    while (pathIdx < path.length - 1) {
      const p0 = path[pathIdx];
      const p1 = path[pathIdx + 1];
      const segDx = p1.x - p0.x;
      const segDy = p1.y - p0.y;
      const segLen = Math.hypot(segDx, segDy);

      if (segLen < 0.0001) {
        pathIdx++;
        pathSubDist = 0;
        continue;
      }

      const avail = segLen - pathSubDist;
      if (avail >= remaining) {
        pathSubDist += remaining;
        const t = pathSubDist / segLen;
        sx = p0.x + segDx * t;
        sy = p0.y + segDy * t;
        break;
      } else {
        remaining -= avail;
        pathIdx++;
        pathSubDist = 0;
      }
    }

    if (s < segments.length) {
      segments[s].x = sx;
      segments[s].y = sy;
    } else {
      segments.push({ x: sx, y: sy });
    }
  }

  if (segments.length > segCount) {
    segments.length = segCount;
  }

  // Trim excess path samples beyond tail + tiny buffer
  const maxKeep = Math.min(path.length, pathIdx + 12);
  if (path.length > maxKeep && maxKeep > 4) {
    path.length = maxKeep;
  }

  return { shedTrailOrbAt };
}
