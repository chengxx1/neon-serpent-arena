import { ARENA_RADIUS, MIN_BOOST_MASS } from './constants';
import { normalizeAngle } from './serpent';
import type { SpatialHash } from './spatialHash';
import type { BotBrain, EnergyOrb, Serpent } from './types';

export interface SegmentRef {
  serpentId: number;
  x: number;
  y: number;
  radius: number;
  isHead: boolean;
}

const WHISKER_OFFSETS = [0, -0.46, 0.46, -0.96, 0.96];
const segQueryScratch: SegmentRef[] = [];
const orbQueryScratch: EnergyOrb[] = [];

export function createBotBrain(index: number): BotBrain {
  const personalities: BotBrain['personality'][] = ['forager', 'hunter', 'flanker'];
  return {
    personality: personalities[index % personalities.length],
    wanderAngle: Math.random() * Math.PI * 2,
    wanderTimer: 0.6 + Math.random() * 1.6,
    boostCooldown: 1.5 + Math.random() * 3.0,
    boostDuration: 0,
    targetOrbId: null,
    rethinkTimer: Math.random() * 0.2,
  };
}

/**
 * Steers an offline AI serpent:
 * 1. Urgently avoids the crimson arena boundary.
 * 2. Scans forward whiskers via SpatialHash to evade rival bodies and head-on collisions.
 * 3. Respects the player's initial 3-second spawn protection bubble so players are never spawn-killed.
 * 4. Forages rich orb clusters & defeated serpent loot ribbons, boosting opportunistically.
 */
export function updateBotAI(
  bot: Serpent,
  dt: number,
  orbGrid: SpatialHash<EnergyOrb>,
  segmentGrid: SpatialHash<SegmentRef>,
  player: Serpent | null,
): boolean {
  const brain = bot.brain;
  if (!brain || !bot.alive) return false;

  brain.wanderTimer -= dt;
  brain.rethinkTimer -= dt;
  brain.boostCooldown = Math.max(0, brain.boostCooldown - dt);
  if (brain.boostDuration > 0) {
    brain.boostDuration = Math.max(0, brain.boostDuration - dt);
  }

  if (brain.wanderTimer <= 0) {
    brain.wanderTimer = 1.1 + Math.random() * 2.2;
    brain.wanderAngle = normalizeAngle(bot.angle + (Math.random() - 0.5) * 1.35);
  }

  let steerX = Math.cos(brain.wanderAngle) * 0.45;
  let steerY = Math.sin(brain.wanderAngle) * 0.45;
  let urgentDanger = false;
  let strongLootOpportunity = false;

  // 1. Arena crimson wall avoidance
  const distFromCenter = Math.hypot(bot.x, bot.y);
  const wallMargin = ARENA_RADIUS - distFromCenter;
  if (wallMargin < 360) {
    const urgency = Math.pow(Math.max(0, (360 - wallMargin) / 360), 1.6);
    const toCenterAngle = Math.atan2(-bot.y, -bot.x);
    steerX += Math.cos(toCenterAngle) * (2.6 + urgency * 8.0);
    steerY += Math.sin(toCenterAngle) * (2.6 + urgency * 8.0);
    if (wallMargin < 155) {
      urgentDanger = true;
    }
  }

  // 2. Respect player's initial spawn shield safe zone
  if (player && player.alive && player.spawnShieldTimer > 0) {
    const pdx = bot.x - player.x;
    const pdy = bot.y - player.y;
    const pdist = Math.hypot(pdx, pdy);
    if (pdist < 420 && pdist > 0.001) {
      const repel = ((420 - pdist) / 420) * 6.5;
      steerX += (pdx / pdist) * repel;
      steerY += (pdy / pdist) * repel;
      if (pdist < 260) {
        urgentDanger = true;
      }
    }
  }

  // 3. Rival serpent body & head avoidance via spatial hash + forward lookahead
  const lookRadius = 210 + bot.radius * 3.2;
  segmentGrid.query(bot.x, bot.y, lookRadius, segQueryScratch);

  let evadeX = 0;
  let evadeY = 0;
  let threatLevel = 0;
  const fwdX = Math.cos(bot.angle);
  const fwdY = Math.sin(bot.angle);

  for (let i = 0; i < segQueryScratch.length; i++) {
    const seg = segQueryScratch[i];
    if (seg.serpentId === bot.id) continue;

    const dx = seg.x - bot.x;
    const dy = seg.y - bot.y;
    const dSq = dx * dx + dy * dy;
    const dangerDist = seg.radius + bot.radius + (seg.isHead ? 150 : 128);
    if (dSq >= dangerDist * dangerDist || dSq < 0.01) continue;

    const d = Math.sqrt(dSq);
    const nx = dx / d;
    const ny = dy / d;
    const dot = nx * fwdX + ny * fwdY;

    // Ignore segments strictly behind us unless super close
    if (dot < -0.25 && d > seg.radius + bot.radius + 36) continue;

    const proximity = (dangerDist - d) / dangerDist;
    const weight = proximity * proximity * (dot > 0 ? 1.85 : 0.75) * (seg.isHead ? 1.35 : 1.0);
    evadeX -= nx * weight;
    evadeY -= ny * weight;
    threatLevel += weight;

    // Add tangential peel-off perpendicular to obstacle so bot glides smoothly around coils
    const cross = fwdX * ny - fwdY * nx;
    const perpSign = cross >= 0 ? -1 : 1;
    evadeX += -ny * perpSign * weight * 0.55;
    evadeY += nx * perpSign * weight * 0.55;
  }

  if (threatLevel > 0.25) {
    steerX += evadeX * 7.2;
    steerY += evadeY * 7.2;
    if (threatLevel > 1.15) {
      urgentDanger = true;
    }
  }

  // Check whisker safety if moderately threatened to pick cleanest escape lane
  if (urgentDanger) {
    let bestScore = -Infinity;
    let bestWhiskerAngle = Math.atan2(steerY, steerX);

    for (let w = 0; w < WHISKER_OFFSETS.length; w++) {
      const testAngle = normalizeAngle(bot.angle + WHISKER_OFFSETS[w]);
      const probeX = bot.x + Math.cos(testAngle) * 115;
      const probeY = bot.y + Math.sin(testAngle) * 115;
      let clearance = ARENA_RADIUS - Math.hypot(probeX, probeY);
      clearance = Math.min(clearance, 260);

      for (let i = 0; i < segQueryScratch.length; i++) {
        const seg = segQueryScratch[i];
        if (seg.serpentId === bot.id) continue;
        const pd = Math.hypot(probeX - seg.x, probeY - seg.y) - seg.radius - bot.radius;
        if (pd < clearance) clearance = pd;
      }

      if (clearance > bestScore) {
        bestScore = clearance;
        bestWhiskerAngle = testAngle;
      }
    }

    steerX = Math.cos(bestWhiskerAngle) * 6.0;
    steerY = Math.sin(bestWhiskerAngle) * 6.0;
  }

  // 4. Foraging dense orb clusters & rich loot ribbons (when not in immediate mortal peril)
  if (!urgentDanger) {
    const scanRadius = brain.personality === 'forager' ? 380 : 320;
    orbGrid.query(bot.x, bot.y, scanRadius, orbQueryScratch);

    let bestOrbScore = 0;
    let bestOrb: EnergyOrb | null = null;
    let lootCount = 0;

    for (let i = 0; i < orbQueryScratch.length; i++) {
      const orb = orbQueryScratch[i];
      const dx = orb.x - bot.x;
      const dy = orb.y - bot.y;
      const dist = Math.hypot(dx, dy);
      if (dist > scanRadius || dist < 4) continue;

      // Avoid chasing orbs stuck right against the deadly outer wall
      if (Math.hypot(orb.x, orb.y) > ARENA_RADIUS - 130) continue;

      const angleToOrb = Math.atan2(dy, dx);
      const turnPenalty = 1 + Math.abs(normalizeAngle(angleToOrb - bot.angle)) * 0.65;
      const lootBoost = orb.kind === 'loot' ? 3.2 : orb.kind === 'mega' ? 1.8 : 1.0;
      if (orb.kind === 'loot' && dist < 260) {
        lootCount++;
      }

      const desirability = (orb.value * lootBoost) / ((dist + 38) * turnPenalty);
      if (desirability > bestOrbScore) {
        bestOrbScore = desirability;
        bestOrb = orb;
      }
    }

    if (bestOrb) {
      const dx = bestOrb.x - bot.x;
      const dy = bestOrb.y - bot.y;
      const d = Math.hypot(dx, dy) || 1;
      const forageWeight = bestOrb.kind === 'loot' ? 3.4 : 2.1;
      steerX += (dx / d) * forageWeight;
      steerY += (dy / d) * forageWeight;

      if (lootCount >= 3 || (bestOrb.kind === 'loot' && d < 240)) {
        strongLootOpportunity = true;
      }
    }
  }

  // Final smooth target angle
  if (steerX * steerX + steerY * steerY > 0.0001) {
    bot.targetAngle = Math.atan2(steerY, steerX);
  }

  // 5. Opportunistic Boost decision
  const hasMassReserve = bot.mass > MIN_BOOST_MASS + 12;
  if (hasMassReserve && brain.boostCooldown <= 0 && brain.boostDuration <= 0) {
    if (strongLootOpportunity && !urgentDanger) {
      brain.boostDuration = 0.65 + Math.random() * 0.65;
      brain.boostCooldown = 3.2 + Math.random() * 2.5;
    } else if (urgentDanger && threatLevel > 1.8 && Math.random() < 0.35) {
      brain.boostDuration = 0.45 + Math.random() * 0.35;
      brain.boostCooldown = 2.8 + Math.random() * 2.0;
    } else if (brain.personality === 'hunter' && bot.mass > 48 && Math.random() < 0.015) {
      brain.boostDuration = 0.5 + Math.random() * 0.5;
      brain.boostCooldown = 4.0 + Math.random() * 3.0;
    }
  }

  return brain.boostDuration > 0 && bot.mass > MIN_BOOST_MASS + 4;
}
