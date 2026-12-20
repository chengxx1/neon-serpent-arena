/**
 * YouTube Playables SDK v1 adapter + deterministic local fallback & debug harness.
 *
 * When running inside YouTube Playables (`window.ytgame?.IN_PLAYABLES_ENV === true`),
 * calls route directly to the official `window.ytgame` API.
 * When running locally / in browser / in Playwright outside YouTube,
 * calls use a clean local fallback backed by localStorage (with safe memory fallback)
 * while recording every lifecycle call to `window.__ytgameDebug`.
 */

export interface YTGameScore {
  value: number;
}

export interface OfficialYTGameSDK {
  SDK_VERSION?: string;
  IN_PLAYABLES_ENV?: boolean;
  game?: {
    firstFrameReady?: () => void;
    gameReady?: () => void;
    saveData?: (data: string) => Promise<void>;
    loadData?: () => Promise<string>;
  };
  engagement?: {
    sendScore?: (score: YTGameScore) => Promise<void>;
  };
  system?: {
    isAudioEnabled?: () => boolean;
    onAudioEnabledChange?: (cb: (isAudioEnabled: boolean) => void) => (() => void) | void;
    onPause?: (cb: () => void) => (() => void) | void;
    onResume?: (cb: () => void) => (() => void) | void;
    getLanguage?: () => Promise<string>;
  };
}

export interface YTGameDebugEvent {
  seq: number;
  type:
    | 'firstFrameReady'
    | 'gameReady'
    | 'loadData'
    | 'saveData'
    | 'sendScore'
    | 'isAudioEnabled'
    | 'onAudioEnabledChange'
    | 'onPause'
    | 'onResume';
  timestamp: number;
  detail?: unknown;
}

export interface YTGameDebugHandle {
  inPlayablesEnv: boolean;
  sdkVersion: string;
  events: YTGameDebugEvent[];
  firstFrameReadyCalled: boolean;
  gameReadyCalled: boolean;
  firstFrameBeforeGameReady: boolean;
  savedData: string;
  highScores: number[];
  audioEnabled: boolean;
  paused: boolean;
  simulatePause: () => void;
  simulateResume: () => void;
  simulateAudioChange: (enabled: boolean) => void;
}

declare global {
  interface Window {
    ytgame?: OfficialYTGameSDK;
    __ytgameDebug?: YTGameDebugHandle;
  }
}

const LOCAL_STORAGE_KEY = 'neon_serpent_arena_yt_save_v1';

export interface SavePayload {
  bestScore: number;
  bestLength: number;
  totalKills: number;
  gamesPlayed: number;
}

class YTGameAdapter {
  private events: YTGameDebugEvent[] = [];
  private seqCounter = 0;
  private firstFrameAt: number | null = null;
  private gameReadyAt: number | null = null;
  private memorySave = '';
  private highScores: number[] = [];
  private audioEnabled = true;
  private paused = false;
  private hasLoadedData = false;
  private pendingSaveData: string | null = null;

  private pauseListeners = new Set<() => void>();
  private resumeListeners = new Set<() => void>();
  private audioListeners = new Set<(enabled: boolean) => void>();

  private sdkHooksRegistered = false;

  constructor() {
    this.audioEnabled = this.readInitialAudioEnabled();
    this.memorySave = this.readLocalFallback();
    this.installDebugHandle();
    this.registerOfficialSystemHooks();
  }

  public get isPlayablesEnv(): boolean {
    return Boolean(typeof window !== 'undefined' && window.ytgame?.IN_PLAYABLES_ENV);
  }

  private readInitialAudioEnabled(): boolean {
    if (this.isPlayablesEnv && typeof window.ytgame?.system?.isAudioEnabled === 'function') {
      try {
        return Boolean(window.ytgame.system.isAudioEnabled());
      } catch {
        return true;
      }
    }
    return true;
  }

  private readLocalFallback(): string {
    try {
      return window.localStorage.getItem(LOCAL_STORAGE_KEY) ?? '';
    } catch {
      return '';
    }
  }

  private writeLocalFallback(data: string): void {
    this.memorySave = data;
    try {
      window.localStorage.setItem(LOCAL_STORAGE_KEY, data);
    } catch {
      // Ignore restricted storage environments
    }
  }

  private record(type: YTGameDebugEvent['type'], detail?: unknown): void {
    this.seqCounter += 1;
    this.events.push({
      seq: this.seqCounter,
      type,
      timestamp: Date.now(),
      detail,
    });
    this.syncDebugHandle();
  }

  private registerOfficialSystemHooks(): void {
    if (this.sdkHooksRegistered || !this.isPlayablesEnv) return;
    this.sdkHooksRegistered = true;

    const sys = window.ytgame?.system;
    if (!sys) return;

    try {
      sys.onPause?.(() => {
        this.triggerPause();
      });
    } catch {
      // Safe fallback
    }

    try {
      sys.onResume?.(() => {
        this.triggerResume();
      });
    } catch {
      // Safe fallback
    }

    try {
      sys.onAudioEnabledChange?.((enabled: boolean) => {
        this.triggerAudioChange(Boolean(enabled));
      });
    } catch {
      // Safe fallback
    }
  }

  private installDebugHandle(): void {
    if (typeof window === 'undefined') return;
    const handle: YTGameDebugHandle = {
      inPlayablesEnv: this.isPlayablesEnv,
      sdkVersion: window.ytgame?.SDK_VERSION ?? 'local-mock-v1',
      events: this.events,
      firstFrameReadyCalled: false,
      gameReadyCalled: false,
      firstFrameBeforeGameReady: false,
      savedData: this.memorySave,
      highScores: this.highScores,
      audioEnabled: this.audioEnabled,
      paused: this.paused,
      simulatePause: () => this.triggerPause(),
      simulateResume: () => this.triggerResume(),
      simulateAudioChange: (enabled: boolean) => this.triggerAudioChange(Boolean(enabled)),
    };
    window.__ytgameDebug = handle;
  }

  private syncDebugHandle(): void {
    if (typeof window === 'undefined' || !window.__ytgameDebug) return;
    const h = window.__ytgameDebug;
    h.inPlayablesEnv = this.isPlayablesEnv;
    h.sdkVersion = window.ytgame?.SDK_VERSION ?? 'local-mock-v1';
    h.firstFrameReadyCalled = this.firstFrameAt !== null;
    h.gameReadyCalled = this.gameReadyAt !== null;
    h.firstFrameBeforeGameReady =
      this.firstFrameAt !== null &&
      this.gameReadyAt !== null &&
      this.firstFrameAt < this.gameReadyAt;
    h.savedData = this.memorySave;
    h.highScores = [...this.highScores];
    h.audioEnabled = this.audioEnabled;
    h.paused = this.paused;
  }

  public firstFrameReady(): void {
    if (this.firstFrameAt !== null) return;
    this.firstFrameAt = this.seqCounter + 1;
    this.record('firstFrameReady');
    if (this.isPlayablesEnv) {
      try {
        window.ytgame?.game?.firstFrameReady?.();
      } catch {
        // Guard against SDK host errors
      }
    }
  }

  public gameReady(): void {
    if (this.gameReadyAt !== null) return;
    this.gameReadyAt = this.seqCounter + 1;
    this.record('gameReady');
    if (this.isPlayablesEnv) {
      try {
        window.ytgame?.game?.gameReady?.();
      } catch {
        // Guard against SDK host errors
      }
    }
  }

  public isAudioEnabled(): boolean {
    if (this.isPlayablesEnv && typeof window.ytgame?.system?.isAudioEnabled === 'function') {
      try {
        this.audioEnabled = Boolean(window.ytgame.system.isAudioEnabled());
      } catch {
        // Keep cached value
      }
    }
    this.record('isAudioEnabled', { enabled: this.audioEnabled });
    return this.audioEnabled;
  }

  public onAudioEnabledChange(cb: (enabled: boolean) => void): () => void {
    this.audioListeners.add(cb);
    return () => {
      this.audioListeners.delete(cb);
    };
  }

  public onPause(cb: () => void): () => void {
    this.pauseListeners.add(cb);
    return () => {
      this.pauseListeners.delete(cb);
    };
  }

  public onResume(cb: () => void): () => void {
    this.resumeListeners.add(cb);
    return () => {
      this.resumeListeners.delete(cb);
    };
  }

  public triggerPause(): void {
    this.paused = true;
    this.record('onPause', { paused: true });
    for (const cb of this.pauseListeners) {
      try {
        cb();
      } catch {
        // Isolate listener error
      }
    }
  }

  public triggerResume(): void {
    this.paused = false;
    this.record('onResume', { paused: false });
    for (const cb of this.resumeListeners) {
      try {
        cb();
      } catch {
        // Isolate listener error
      }
    }
  }

  public triggerAudioChange(enabled: boolean): void {
    this.audioEnabled = enabled;
    this.record('onAudioEnabledChange', { enabled });
    for (const cb of this.audioListeners) {
      try {
        cb(enabled);
      } catch {
        // Isolate listener error
      }
    }
  }

  public async loadData(): Promise<string> {
    let loaded = '';
    if (this.isPlayablesEnv && typeof window.ytgame?.game?.loadData === 'function') {
      try {
        loaded = (await window.ytgame.game.loadData()) ?? '';
      } catch {
        loaded = this.readLocalFallback();
      }
    } else {
      loaded = this.readLocalFallback();
    }
    this.memorySave = loaded;
    this.hasLoadedData = true;
    this.record('loadData', { length: loaded.length });
    if (this.pendingSaveData !== null) {
      const queued = this.pendingSaveData;
      this.pendingSaveData = null;
      await this.saveData(queued);
    }
    return loaded;
  }

  public async saveData(data: string): Promise<void> {
    // Official YT Playables certification rule: MUST await loadData() before calling saveData(),
    // and data must be <= 3 MiB UTF-16 string.
    if (!this.hasLoadedData) {
      this.pendingSaveData = data;
      return;
    }
    this.writeLocalFallback(data);
    this.record('saveData', { data });
    if (this.isPlayablesEnv && typeof window.ytgame?.game?.saveData === 'function') {
      try {
        await window.ytgame.game.saveData(data);
      } catch {
        // Non-fatal in case quota/host rejects
      }
    }
  }

  public async sendScore(value: number): Promise<void> {
    const cleanValue = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)));
    if (cleanValue <= 0) return;
    this.highScores.push(cleanValue);
    this.record('sendScore', { value: cleanValue });
    if (this.isPlayablesEnv && typeof window.ytgame?.engagement?.sendScore === 'function') {
      try {
        await window.ytgame.engagement.sendScore({ value: cleanValue });
      } catch {
        // Non-fatal
      }
    }
  }
}

export const ytSdk = new YTGameAdapter();

export function parseSavePayload(raw: string): SavePayload {
  const defaults: SavePayload = {
    bestScore: 0,
    bestLength: 0,
    totalKills: 0,
    gamesPlayed: 0,
  };
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw) as Partial<SavePayload>;
    return {
      bestScore:
        typeof parsed.bestScore === 'number' && Number.isFinite(parsed.bestScore)
          ? Math.max(0, Math.floor(parsed.bestScore))
          : 0,
      bestLength:
        typeof parsed.bestLength === 'number' && Number.isFinite(parsed.bestLength)
          ? Math.max(0, Math.floor(parsed.bestLength))
          : 0,
      totalKills:
        typeof parsed.totalKills === 'number' && Number.isFinite(parsed.totalKills)
          ? Math.max(0, Math.floor(parsed.totalKills))
          : 0,
      gamesPlayed:
        typeof parsed.gamesPlayed === 'number' && Number.isFinite(parsed.gamesPlayed)
          ? Math.max(0, Math.floor(parsed.gamesPlayed))
          : 0,
    };
  } catch {
    return defaults;
  }
}
