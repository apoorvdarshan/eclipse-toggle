import * as THREE from 'three';
import type { AppContext } from '../../core/types';

/**
 * Opt-in verification overlay (`?ctrlviz`): draws the live toggle geometry (track, deformed knob, a glyph for the
 * eclipse phase) and the controller's state on a 2D canvas, so the physics can be judged in headless captures even
 * while the visual modules are still in progress. Never loaded otherwise.
 */
export interface Viz {
  schedule(): void;
  resize(): void;
  dispose(): void;
}

export function createViz(ctx: AppContext): Viz {
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:3';
  ctx.container.appendChild(canvas);
  const g = canvas.getContext('2d');
  let raf = 0;
  let W = 1;
  let H = 1;
  let dpr = 1;
  const v = new THREE.Vector3();

  const resize = (): void => {
    W = Math.max(1, ctx.size.width);
    H = Math.max(1, ctx.size.height);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  };
  resize();

  const proj = (x: number, y: number): [number, number] => {
    v.set(x, y, 0).applyMatrix4(ctx.layout.matrix).project(ctx.cameras.main);
    return [(v.x * 0.5 + 0.5) * W, (0.5 - v.y * 0.5) * H];
  };

  const roundRect = (c: CanvasRenderingContext2D, cx: number, cy: number, hw: number, hh: number, r: number): void => {
    const rr = Math.min(r, hw, hh);
    const corners: Array<[number, number, number]> = [
      [hw - rr, hh - rr, 0],
      [-(hw - rr), hh - rr, 90],
      [-(hw - rr), -(hh - rr), 180],
      [hw - rr, -(hh - rr), 270],
    ];
    c.beginPath();
    let first = true;
    for (const [ox, oy, a0] of corners) {
      for (let i = 0; i <= 16; i++) {
        const a = ((a0 + (i * 90) / 16) * Math.PI) / 180;
        const [sx, sy] = proj(cx + ox + rr * Math.cos(a), cy + oy + rr * Math.sin(a));
        if (first) c.moveTo(sx, sy);
        else c.lineTo(sx, sy);
        first = false;
      }
    }
    c.closePath();
  };

  const draw = (): void => {
    if (!g) return;
    const s = ctx.state;
    const ch = ctx.ch;
    const L = ctx.layout;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const light = ch.theme > 0.5;
    const ink = light ? 'rgba(38,30,22,0.9)' : 'rgba(246,234,212,0.9)';
    const accent = light ? 'rgba(150,104,40,0.95)' : 'rgba(231,204,158,0.95)';

    // Focus ring (what the track should draw from state.focus).
    if (s.focus > 0.01) {
      g.save();
      g.globalAlpha = s.focus;
      g.lineWidth = 2;
      g.strokeStyle = accent;
      g.setLineDash([6, 4]);
      roundRect(g, 0, 0, 2.06, 0.92, 0.92);
      g.stroke();
      g.restore();
    }
    // Track.
    g.lineWidth = 1.25 + s.hover * 1.25;
    g.strokeStyle = ink;
    roundRect(g, 0, 0, 2, 0.86, 0.86);
    g.stroke();
    // Rest slots.
    g.save();
    g.globalAlpha = 0.35;
    g.setLineDash([3, 4]);
    g.lineWidth = 1;
    for (const x of [-L.knobTravel, L.knobTravel]) {
      roundRect(g, x, 0, L.dims.knobW / 2, L.dims.knobH / 2, L.dims.knobR);
      g.stroke();
    }
    g.restore();
    // Knob (deformed).
    roundRect(g, L.knobCenter.x, L.knobCenter.y, L.knobSize.x / 2, L.knobSize.y / 2, L.knobRadius);
    g.fillStyle = light ? 'rgba(255,255,255,0.38)' : `rgba(255,255,255,${0.06 + 0.06 * s.press})`;
    g.fill();
    g.lineWidth = 2 + 2 * s.press;
    g.strokeStyle = accent;
    g.stroke();

    // Celestial glyph from ch.eclipse / rays / flare.
    const [cx, cy] = proj(L.knobCenter.x, L.knobCenter.y);
    const r = 0.21 * L.cssPxPerUnit;
    const e = ch.eclipse;
    g.save();
    if (e <= 0.5) {
      const off = r * 1.25 * (1 - e * 2);
      g.beginPath();
      g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fillStyle = light ? 'rgba(40,32,24,0.9)' : 'rgba(250,244,232,0.95)';
      g.fill();
      g.beginPath();
      g.arc(cx - off * 0.45 - r * 0.0, cy - off * 0.35, r * 1.0, 0, Math.PI * 2);
      g.fillStyle = 'rgba(14,11,10,0.97)';
      g.fill();
    } else {
      const k = (e - 0.5) * 2;
      g.beginPath();
      g.arc(cx, cy, r * (0.35 + 0.35 * k), 0, Math.PI * 2);
      g.fillStyle = light ? 'rgba(30,25,20,0.92)' : 'rgba(255,236,200,0.95)';
      g.fill();
      g.lineCap = 'round';
      g.lineWidth = Math.max(1.5, r * 0.16);
      g.strokeStyle = g.fillStyle;
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const r0 = r * 1.0;
        const r1 = r0 + r * 0.55 * ch.rays;
        if (ch.rays < 0.01) continue;
        g.beginPath();
        g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        g.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        g.stroke();
      }
    }
    // Corona ring around totality + diamond bead.
    const ring = Math.exp(-(((e - 0.5) / 0.09) ** 2));
    if (ring > 0.01) {
      g.globalAlpha = ring;
      g.beginPath();
      g.arc(cx, cy, r * 1.02, 0, Math.PI * 2);
      g.lineWidth = 1.6;
      g.strokeStyle = 'rgba(255,215,161,1)';
      g.stroke();
    }
    if (ch.flare > 0.01) {
      g.globalAlpha = ch.flare;
      g.beginPath();
      g.arc(cx - r * 0.72, cy - r * 0.7, r * 0.22 + r * 0.25 * ch.flare, 0, Math.PI * 2);
      g.fillStyle = 'rgba(255,250,240,1)';
      g.fill();
    }
    g.restore();

    // Pointer.
    const px = (s.pointer.x * 0.5 + 0.5) * W;
    const py = (0.5 - s.pointer.y * 0.5) * H;
    g.save();
    g.globalAlpha = 0.25 + 0.6 * s.pointerActive;
    g.strokeStyle = accent;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(px - 8, py);
    g.lineTo(px + 8, py);
    g.moveTo(px, py - 8);
    g.lineTo(px, py + 8);
    g.stroke();
    g.restore();

    // State HUD.
    const rows: Array<[string, number, number]> = [
      ['p', s.p, 1],
      ['knob', s.knob, 1],
      ['pVel/4', s.pVel / 4, 1],
      ['knobVel/8', s.knobVel / 8, 1],
      ['press', s.press, 1],
      ['hover', s.hover, 1],
      ['focus', s.focus, 1],
      ['ptrActive', s.pointerActive, 1],
      ['eclipse', ch.eclipse, 1],
      ['flare', ch.flare, 1],
      ['theme', ch.theme, 1],
      ['energy', ch.energy, 1],
    ];
    const x0 = 16;
    const bw = 150;
    const rowH = 15;
    const y0 = H - 16 - rows.length * rowH - 18;
    g.fillStyle = light ? 'rgba(255,255,255,0.55)' : 'rgba(0,0,0,0.45)';
    g.fillRect(x0 - 8, y0 - 22, bw + 110, rows.length * rowH + 34);
    g.font = '11px ui-monospace, Menlo, monospace';
    g.textBaseline = 'middle';
    g.fillStyle = ink;
    g.fillText(`target ${s.target ? 'light' : 'dark'}${s.dragging ? '  DRAG' : ''}${s.reducedMotion ? '  reduced' : ''}`, x0, y0 - 10);
    rows.forEach(([label, val], i) => {
      const y = y0 + i * rowH + rowH / 2;
      g.fillStyle = ink;
      g.fillText(label, x0, y);
      const bx = x0 + 70;
      g.globalAlpha = 0.25;
      g.fillRect(bx, y - 4, bw, 8);
      g.globalAlpha = 1;
      const zero = label.includes('Vel') ? bx + bw / 2 : bx;
      const span = label.includes('Vel') ? bw / 2 : bw;
      g.fillStyle = accent;
      const w = Math.max(-span, Math.min(span * 1.2, val * span));
      g.fillRect(w >= 0 ? zero : zero + w, y - 4, Math.abs(w), 8);
      g.fillStyle = ink;
      g.fillText(val.toFixed(3), bx + bw + 8, y);
    });
  };

  return {
    schedule() {
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          draw();
        });
      }
    },
    resize,
    dispose() {
      cancelAnimationFrame(raf);
      canvas.remove();
    },
  };
}