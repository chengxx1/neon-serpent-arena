/**
 * Pre-rendered offscreen radial glow sprite cache.
 * Eliminates expensive per-frame `ctx.shadowBlur` calls so 400+ glowing orbs
 * and 11 luminous neon serpents render at a locked 60 FPS on mobile & desktop.
 */
export class GlowSpriteCache {
  private readonly glowSprites = new Map<string, HTMLCanvasElement>();
  private readonly orbSprites = new Map<string, HTMLCanvasElement>();

  public getSoftGlow(color: string): HTMLCanvasElement {
    let canvas = this.glowSprites.get(color);
    if (canvas) return canvas;

    const size = 64;
    const half = size / 2;
    canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const grad = ctx.createRadialGradient(half, half, 1, half, half, half);
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(0.22, color);
      grad.addColorStop(0.55, this.withAlpha(color, 0.34));
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, size, size);
    }

    this.glowSprites.set(color, canvas);
    return canvas;
  }

  public getOrbSprite(coreColor: string, glowColor: string): HTMLCanvasElement {
    const key = `${coreColor}|${glowColor}`;
    let canvas = this.orbSprites.get(key);
    if (canvas) return canvas;

    const size = 64;
    const half = size / 2;
    canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      // Soft outer halo
      const outer = ctx.createRadialGradient(half, half, 3, half, half, half);
      outer.addColorStop(0, '#ffffff');
      outer.addColorStop(0.24, coreColor);
      outer.addColorStop(0.5, this.withAlpha(glowColor, 0.55));
      outer.addColorStop(0.78, this.withAlpha(glowColor, 0.16));
      outer.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = outer;
      ctx.fillRect(0, 0, size, size);

      // Crisp bright bioluminescent inner pearl
      ctx.beginPath();
      ctx.arc(half, half, 9.5, 0, Math.PI * 2);
      ctx.fillStyle = coreColor;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(half - 2, half - 2, 4.8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.fill();
    }

    this.orbSprites.set(key, canvas);
    return canvas;
  }

  private withAlpha(hex: string, alpha: number): string {
    const clean = hex.replace('#', '');
    if (clean.length === 6) {
      const r = parseInt(clean.slice(0, 2), 16);
      const g = parseInt(clean.slice(2, 4), 16);
      const b = parseInt(clean.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return `rgba(${r},${g},${b},${alpha})`;
      }
    }
    return `rgba(0,229,255,${alpha})`;
  }
}
