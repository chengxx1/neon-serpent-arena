import './styles.css';
import { ArenaAudioSynth } from './audio/synth';
import { ArenaEngine } from './game/arenaEngine';
import type { GameDebugSnapshot, HudSnapshot } from './game/types';
import { parseSavePayload, type SavePayload, ytSdk } from './sdk/ytgame';

declare global {
  interface Window {
    __gameDebug?: () => GameDebugSnapshot;
  }
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

async function bootstrap(): Promise<void> {
  const appEl = getEl<HTMLDivElement>('app');
  const canvasEl = getEl<HTMLCanvasElement>('arena-canvas');
  const minimapEl = getEl<HTMLCanvasElement>('minimap-canvas');

  // HUD elements (every data-testid is unique in the DOM)
  const scoreEl = getEl<HTMLSpanElement>('hud-score');
  const bestEl = getEl<HTMLSpanElement>('hud-best');
  const killsEl = getEl<HTMLSpanElement>('hud-kills');
  const lengthEl = getEl<HTMLSpanElement>('hud-length');
  const rankEl = getEl<HTMLSpanElement>('hud-rank');
  const leaderboardListEl = getEl<HTMLOListElement>('leaderboard-list');
  const audioStatusEl = getEl<HTMLSpanElement>('audio-status');
  const bgmBtn = getEl<HTMLButtonElement>('btn-bgm');
  const pauseBtn = getEl<HTMLButtonElement>('btn-pause');
  const boostBtn = getEl<HTMLButtonElement>('btn-boost');
  const killBannerEl = getEl<HTMLDivElement>('kill-banner');

  // Overlay elements
  const titleOverlay = getEl<HTMLElement>('overlay-title');
  const titleBestEl = getEl<HTMLElement>('title-best-value');
  const titleLengthEl = getEl<HTMLElement>('title-length-value');
  const playBtn = getEl<HTMLButtonElement>('btn-play');

  const pauseOverlay = getEl<HTMLElement>('overlay-pause');
  const pauseKickerEl = getEl<HTMLElement>('pause-kicker');
  const pauseTitleEl = getEl<HTMLElement>('pause-title');
  const pauseSubtextEl = getEl<HTMLElement>('pause-subtext');
  const resumeBtn = getEl<HTMLButtonElement>('btn-resume');
  const pauseRestartBtn = getEl<HTMLButtonElement>('btn-pause-restart');

  const gameoverOverlay = getEl<HTMLElement>('overlay-gameover');
  const gameoverReasonEl = getEl<HTMLElement>('gameover-reason');
  const finalScoreEl = getEl<HTMLElement>('final-score');
  const finalBestEl = getEl<HTMLElement>('final-best');
  const finalLengthEl = getEl<HTMLElement>('final-length');
  const finalKillsEl = getEl<HTMLElement>('final-kills');
  const replayBtn = getEl<HTMLButtonElement>('btn-replay');

  // Hold Play button briefly until loadData() + gameReady() finish
  playBtn.disabled = true;

  // 1. Initialize audio strictly subordinate to YouTube Playables SDK
  const audio = new ArenaAudioSynth();
  const initialAudioEnabled = ytSdk.isAudioEnabled();
  audio.setHostAudioEnabled(initialAudioEnabled);

  const syncAudioUI = () => {
    const hostOn = audio.isHostAudioEnabled;
    const bgmOn = audio.isBgmEnabled;

    audioStatusEl.textContent = hostOn ? 'SFX ON' : 'MUTED';
    audioStatusEl.classList.toggle('is-muted', !hostOn);

    if (!hostOn) {
      bgmBtn.textContent = 'BGM MUTED';
      bgmBtn.classList.remove('is-active');
      bgmBtn.classList.add('is-muted');
      bgmBtn.setAttribute('aria-pressed', 'false');
    } else {
      bgmBtn.textContent = bgmOn ? 'BGM ON' : 'BGM OFF';
      bgmBtn.classList.toggle('is-active', bgmOn);
      bgmBtn.classList.remove('is-muted');
      bgmBtn.setAttribute('aria-pressed', bgmOn ? 'true' : 'false');
    }
  };
  syncAudioUI();

  // Persistent save state (hydrated strictly via ytSdk.loadData() before any saveData())
  let saveState: SavePayload = {
    bestScore: 0,
    bestLength: 0,
    totalKills: 0,
    gamesPlayed: 0,
  };
  let dataLoaded = false;
  let lastSentHighScore = 0;
  let killBannerTimer: number | null = null;
  let lastRenderedLbKey = '';

  const persistProgress = (forceSendScore: boolean): void => {
    if (!dataLoaded) return;
    const payload = JSON.stringify(saveState);
    void ytSdk.saveData(payload);
    if (
      saveState.bestScore > 0 &&
      (saveState.bestScore > lastSentHighScore || (forceSendScore && lastSentHighScore !== saveState.bestScore))
    ) {
      lastSentHighScore = saveState.bestScore;
      void ytSdk.sendScore(saveState.bestScore);
    }
  };

  const showKillBanner = (text: string, accentColor: string): void => {
    killBannerEl.textContent = text;
    killBannerEl.style.borderColor = accentColor;
    killBannerEl.classList.add('is-visible');
    if (killBannerTimer !== null) {
      window.clearTimeout(killBannerTimer);
    }
    killBannerTimer = window.setTimeout(() => {
      killBannerEl.classList.remove('is-visible');
      killBannerTimer = null;
    }, 2100);
  };

  const renderHudSnapshot = (snap: HudSnapshot): void => {
    appEl.dataset.phase = snap.phase;
    appEl.dataset.layout = snap.layoutMode;

    scoreEl.textContent = String(snap.score);
    bestEl.textContent = String(snap.bestScore);
    killsEl.textContent = String(snap.kills);
    lengthEl.textContent = String(snap.length);
    rankEl.textContent = `#${snap.rank}`;

    titleBestEl.textContent = String(saveState.bestScore);
    titleLengthEl.textContent = String(saveState.bestLength);

    pauseBtn.disabled = snap.pausedByHost || snap.phase !== 'playing';
    boostBtn.classList.toggle('is-boosting', snap.boosting);
    boostBtn.classList.toggle('is-depleted', !snap.canBoost);

    // Update Top-5 Leaderboard only when entries change
    const playerInTop5 = snap.leaderboard.some((e) => e.isPlayer);
    const lbRows = [...snap.leaderboard];
    if (!playerInTop5 && snap.playerEntry && snap.phase === 'playing') {
      lbRows.push(snap.playerEntry);
    }

    const lbKey = lbRows.map((r) => `${r.rank}:${r.name}:${r.length}:${r.isPlayer ? 1 : 0}`).join('|');
    if (lbKey !== lastRenderedLbKey) {
      lastRenderedLbKey = lbKey;
      leaderboardListEl.innerHTML = '';
      for (let i = 0; i < lbRows.length; i++) {
        const entry = lbRows[i];
        const li = document.createElement('li');
        li.className = 'lb-row';
        if (entry.isPlayer) li.classList.add('is-player');
        if (!playerInTop5 && i === lbRows.length - 1 && entry.isPlayer) {
          li.classList.add('is-extra');
        }

        const posSpan = document.createElement('span');
        posSpan.className = 'lb-pos';
        posSpan.textContent = `#${entry.rank}`;

        const nameSpan = document.createElement('span');
        nameSpan.className = 'lb-name';
        const dot = document.createElement('span');
        dot.className = 'lb-swatch';
        dot.style.backgroundColor = entry.color;
        nameSpan.appendChild(dot);
        nameSpan.appendChild(document.createTextNode(entry.name));

        const massSpan = document.createElement('span');
        massSpan.className = 'lb-mass';
        massSpan.textContent = String(entry.length);

        li.append(posSpan, nameSpan, massSpan);
        leaderboardListEl.appendChild(li);
      }
    }

    // Modal visibility & strict Host Pause enforcement
    const showPauseOverlay = snap.pausedByHost || snap.phase === 'paused';
    const showTitleOverlay = !snap.pausedByHost && snap.phase === 'title';
    const showGameoverOverlay = !snap.pausedByHost && snap.phase === 'gameover';

    titleOverlay.classList.toggle('is-open', showTitleOverlay);
    pauseOverlay.classList.toggle('is-open', showPauseOverlay);
    pauseOverlay.classList.toggle('is-host-paused', snap.pausedByHost);
    gameoverOverlay.classList.toggle('is-open', showGameoverOverlay);

    if (snap.pausedByHost) {
      pauseKickerEl.textContent = 'YOUTUBE PLAYABLES';
      pauseTitleEl.innerHTML = 'GAME <span>PAUSED</span>';
      pauseSubtextEl.textContent = 'Paused by YouTube Playables';
      resumeBtn.disabled = true;
      resumeBtn.hidden = true;
      pauseRestartBtn.disabled = true;
      pauseRestartBtn.hidden = true;
      replayBtn.disabled = true;
    } else {
      pauseKickerEl.textContent = 'PAUSED';
      pauseTitleEl.innerHTML = 'ARENA <span>STASIS</span>';
      pauseSubtextEl.textContent = 'Serpent neural link on hold.';
      resumeBtn.disabled = false;
      resumeBtn.hidden = false;
      pauseRestartBtn.disabled = false;
      pauseRestartBtn.hidden = false;
      replayBtn.disabled = false;
    }
  };

  // 2. Construct engine and paint the very first frame immediately
  const engine = new ArenaEngine(canvasEl, minimapEl, audio, {
    onHudUpdate: renderHudSnapshot,
    onScoreMilestone: (_score, bestScore, length, _kills) => {
      let changed = false;
      if (bestScore > saveState.bestScore) {
        saveState.bestScore = bestScore;
        changed = true;
      }
      if (length > saveState.bestLength) {
        saveState.bestLength = length;
        changed = true;
      }
      if (changed) {
        persistProgress(false);
      }
    },
    onGameOver: (finalScore, bestScore, finalLength, runKills, reason) => {
      saveState.bestScore = Math.max(saveState.bestScore, bestScore, finalScore);
      saveState.bestLength = Math.max(saveState.bestLength, finalLength);
      saveState.totalKills += runKills;
      saveState.gamesPlayed += 1;

      gameoverReasonEl.textContent = reason;
      finalScoreEl.textContent = String(finalScore);
      finalBestEl.textContent = String(saveState.bestScore);
      finalLengthEl.textContent = String(finalLength);
      finalKillsEl.textContent = String(runKills);

      persistProgress(true);
    },
    onKillBanner: showKillBanner,
  });

  // Expose deterministic debug snapshot for Playwright / QA verification
  window.__gameDebug = () => engine.getDebugSnapshot();

  // Render first frame BEFORE signaling ytSdk.firstFrameReady()
  engine.renderSingleFrame();
  ytSdk.firstFrameReady();

  // 3. Subscribe strictly to YouTube Playables lifecycle callbacks (NO visibilitychange pause!)
  ytSdk.onAudioEnabledChange((enabled) => {
    audio.setHostAudioEnabled(enabled);
    syncAudioUI();
  });

  ytSdk.onPause(() => {
    // Save current progress before pausing
    const currentBest = Math.max(saveState.bestScore, engine.getBestScore(), engine.getScore());
    if (currentBest > saveState.bestScore) {
      saveState.bestScore = currentBest;
    }
    const currentLen = engine.getDebugSnapshot().length;
    if (currentLen > saveState.bestLength) {
      saveState.bestLength = currentLen;
    }
    persistProgress(true);
    engine.handleHostPause();
  });

  ytSdk.onResume(() => {
    engine.handleHostResume();
  });

  // 4. Load saved data BEFORE enabling saves or calling gameReady()
  const rawSaved = await ytSdk.loadData();
  saveState = parseSavePayload(rawSaved);
  dataLoaded = true;
  lastSentHighScore = saveState.bestScore;
  engine.setSavedBestScore(saveState.bestScore);
  titleBestEl.textContent = String(saveState.bestScore);
  titleLengthEl.textContent = String(saveState.bestLength);

  // 5. Wire UI buttons & responsive arena inputs
  playBtn.addEventListener('click', () => {
    playBtn.blur();
    if (engine.isPausedByHost()) return;
    engine.startGame();
  });

  pauseBtn.addEventListener('click', () => {
    pauseBtn.blur();
    if (engine.isPausedByHost()) return;
    audio.unlockFromGesture();
    audio.playUiClick();
    engine.pauseManual();
  });

  resumeBtn.addEventListener('click', () => {
    resumeBtn.blur();
    if (engine.isPausedByHost()) return;
    audio.unlockFromGesture();
    audio.playUiClick();
    engine.resumeManual();
  });

  pauseRestartBtn.addEventListener('click', () => {
    pauseRestartBtn.blur();
    if (engine.isPausedByHost()) return;
    audio.unlockFromGesture();
    audio.playUiClick();
    engine.restartGame();
  });

  replayBtn.addEventListener('click', () => {
    replayBtn.blur();
    if (engine.isPausedByHost()) return;
    engine.restartGame();
  });

  bgmBtn.addEventListener('click', () => {
    bgmBtn.blur();
    // Subordinate toggle: NEVER overrides YouTube host mute!
    audio.toggleBgm();
    if (audio.isHostAudioEnabled) {
      audio.unlockFromGesture();
      audio.playUiClick();
    }
    syncAudioUI();
  });

  // Clean multi-touch & mouse Boost button
  const releaseBoostBtn = () => engine.setBoostButtonHeld(false);
  boostBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      boostBtn.setPointerCapture(e.pointerId);
    } catch {
      // Optional pointer capture
    }
    engine.setBoostButtonHeld(true);
  });
  boostBtn.addEventListener('pointerup', (e) => {
    e.preventDefault();
    e.stopPropagation();
    releaseBoostBtn();
  });
  boostBtn.addEventListener('pointercancel', releaseBoostBtn);
  boostBtn.addEventListener('lostpointercapture', releaseBoostBtn);

  // Canvas steering & mouse boost
  canvasEl.addEventListener('pointerdown', (e) => {
    try {
      canvasEl.setPointerCapture(e.pointerId);
    } catch {
      // Optional pointer capture
    }
    engine.onPointerDown(e);
  });
  canvasEl.addEventListener('pointermove', (e) => engine.onPointerMove(e));
  canvasEl.addEventListener('pointerup', (e) => engine.onPointerUp(e));
  canvasEl.addEventListener('pointercancel', (e) => engine.onPointerUp(e));
  canvasEl.addEventListener('contextmenu', (e) => e.preventDefault());

  // Keyboard steering, boost, start & pause
  window.addEventListener('keydown', (e) => engine.onKeyDown(e));
  window.addEventListener('keyup', (e) => engine.onKeyUp(e));
  window.addEventListener('blur', () => {
    engine.setBoostButtonHeld(false);
  });

  window.addEventListener('resize', () => {
    engine.handleResize();
    appEl.dataset.layout = engine.getLayoutMode();
  });

  // 6. Start interactive simulation loop and signal gameReady()
  playBtn.disabled = false;
  engine.startLoop();
  ytSdk.gameReady();
}

void bootstrap();
