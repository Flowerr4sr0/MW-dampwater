(function (Scratch) {
  'use strict';

  if (!Scratch.extensions.unsandboxed) {
    throw new Error('Damp & Water Stream extension must run unsandboxed.');
  }

  const vm = Scratch.vm;
  const runtime = vm.runtime;

  // Store dampness per sprite target ID: { wetness: 0..100, relX: -1..1, relY: -1..1, radius: 0.1..1, dripTimer: 0 }
  const dampStates = new Map();
  // Falling drip particles: { x, y, vx, vy, size, alpha }
  const drips = [];
  // Active water streams: Map<id, { x, y, vx, vy, width, length, active }>
  const streams = new Map();
  // Stream splash droplets: { x, y, vx, vy, size, alpha }
  const streamParticles = [];

  let overlayCanvas = null;
  let overlayCtx = null;
  let maskCanvas = null;
  let maskCtx = null;
  let lastTime = performance.now();

  function ensureOverlay() {
    const renderer = runtime.renderer;
    if (!renderer || !renderer.canvas) return null;
    const stageCanvas = renderer.canvas;
    const parent = stageCanvas.parentElement;
    if (!parent) return null;

    if (!overlayCanvas) {
      overlayCanvas = document.createElement('canvas');
      overlayCanvas.style.position = 'absolute';
      overlayCanvas.style.pointerEvents = 'none';
      overlayCanvas.style.zIndex = '15';
      overlayCtx = overlayCanvas.getContext('2d');
      parent.appendChild(overlayCanvas);
    }

    if (overlayCanvas.parentElement !== parent) {
      parent.appendChild(overlayCanvas);
    }

    // Match stage canvas CSS size and position
    const rect = stageCanvas.getBoundingClientRect();
    const parentRect = parent.getBoundingClientRect();
    overlayCanvas.style.left = `${rect.left - parentRect.left}px`;
    overlayCanvas.style.top = `${rect.top - parentRect.top}px`;
    overlayCanvas.style.width = `${rect.width}px`;
    overlayCanvas.style.height = `${rect.height}px`;

    const w = runtime.stageWidth || 480;
    const h = runtime.stageHeight || 360;
    if (overlayCanvas.width !== w || overlayCanvas.height !== h) {
      overlayCanvas.width = w;
      overlayCanvas.height = h;
    }

    if (!maskCanvas) {
      maskCanvas = document.createElement('canvas');
      maskCtx = maskCanvas.getContext('2d');
    }
    if (maskCanvas.width !== w || maskCanvas.height !== h) {
      maskCanvas.width = w;
      maskCanvas.height = h;
    }

    return overlayCtx;
  }

  // Convert Scratch stage coords (0,0 center) to Canvas coords (0,0 top-left)
  function toCanvasX(sx, w) {
    return sx + w / 2;
  }
  function toCanvasY(sy, h) {
    return h / 2 - sy;
  }

  function getSpriteMenu() {
    const list = [];
    for (const target of runtime.targets) {
      if (target.isOriginal && !target.isStage) {
        list.push({ text: target.getName(), value: target.getName() });
      }
    }
    return list.length ? list : [{ text: 'Sprite1', value: 'Sprite1' }];
  }

  function findTarget(name) {
    return runtime.targets.find((t) => t.isOriginal && !t.isStage && t.getName() === name) || null;
  }

  function getOrCreateDamp(target) {
    if (!dampStates.has(target.id)) {
      dampStates.set(target.id, {
        wetness: 0,
        relX: 0,
        relY: -0.2,
        radius: 0.45,
        dripTimer: 0
      });
    }
    return dampStates.get(target.id);
  }

  function drawSpriteSilhouette(ctx, target, w, h) {
    const drawable = runtime.renderer._allDrawables[target.drawableID];
    if (!drawable || !drawable.skin) return false;
    const skin = drawable.skin;

    // Try extracting image/canvas from skin
    let img = null;
    if (skin._image) img = skin._image;
    else if (skin._canvas) img = skin._canvas;
    else if (skin._svgImage) img = skin._svgImage;

    const bounds = target.getBounds();
    const bw = Math.max(1, bounds.right - bounds.left);
    const bh = Math.max(1, bounds.top - bounds.bottom);
    const cx = toCanvasX((bounds.left + bounds.right) / 2, w);
    const cy = toCanvasY((bounds.top + bounds.bottom) / 2, h);

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(((target.direction - 90) * Math.PI) / 180);

    if (img && img.width && img.height) {
      ctx.drawImage(img, -bw / 2, -bh / 2, bw, bh);
    } else {
      // Fallback rounded silhouette if vector skin isn't rasterized yet
      ctx.fillStyle = '#000';
      ctx.beginPath();
      ctx.ellipse(0, 0, bw / 2, bh / 2, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    return true;
  }

  function updateAndRender() {
    const ctx = ensureOverlay();
    if (!ctx) return;

    const now = performance.now();
    const dt = Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;

    const w = overlayCanvas.width;
    const h = overlayCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // 1. Update & Draw Running Water Streams
    for (const [id, stream] of streams.entries()) {
      if (!stream.active) continue;

      // Spawn stream particles along stream path
      if (Math.random() < 0.85) {
        streamParticles.push({
          x: stream.x + (Math.random() - 0.5) * stream.width,
          y: stream.y,
          vx: stream.vx + (Math.random() - 0.5) * 0.6,
          vy: stream.vy,
          size: Math.max(2, stream.width * 0.45),
          alpha: 0.75,
          splashed: false
        });
      }

      // Draw core stream ribbon
      const startX = toCanvasX(stream.x, w);
      const startY = toCanvasY(stream.y, h);
      const endX = toCanvasX(stream.x + stream.vx * 18, w);
      const endY = toCanvasY(stream.y + stream.vy * 18, h);

      const grad = ctx.createLinearGradient(startX, startY, endX, endY);
      grad.addColorStop(0, 'rgba(110, 210, 255, 0.75)');
      grad.addColorStop(1, 'rgba(110, 210, 255, 0.0)');

      ctx.strokeStyle = grad;
      ctx.lineWidth = stream.width;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.lineTo(endX, endY);
      ctx.stroke();
    }

    // 2. Update Stream Particles & Check Sprite Contact
    for (let i = streamParticles.length - 1; i >= 0; i--) {
      const p = streamParticles[i];
      p.vy -= 0.35; // Gravity
      p.x += p.vx;
      p.y += p.vy;

      // Check collision with any visible sprite
      if (!p.splashed) {
        for (const target of runtime.targets) {
          if (!target.isOriginal || target.isStage || !target.visible) continue;
          const b = target.getBounds();
          if (p.x >= b.left && p.x <= b.right && p.y >= b.bottom && p.y <= b.top) {
            const state = getOrCreateDamp(target);
            state.wetness = Math.min(100, state.wetness + 1.2);
            // Set damp center near impact point
            const bw = Math.max(1, b.right - b.left);
            const bh = Math.max(1, b.top - b.bottom);
            const hitRelX = ((p.x - (b.left + b.right) / 2) / (bw / 2));
            const hitRelY = ((p.y - (b.bottom + b.top) / 2) / (bh / 2));
            state.relX = state.relX * 0.85 + hitRelX * 0.15;
            state.relY = state.relY * 0.85 + hitRelY * 0.15;

            // Deflect splash outward
            p.splashed = true;
            p.vx = (Math.random() - 0.5) * 4.5;
            p.vy = Math.random() * 2.5 + 0.5;
            p.size *= 0.7;
            break;
          }
        }
      } else {
        p.alpha -= 0.04;
      }

      if (p.y < -h / 2 - 20 || p.alpha <= 0) {
        streamParticles.splice(i, 1);
        continue;
      }

      ctx.fillStyle = `rgba(145, 225, 255, ${Math.max(0, p.alpha)})`;
      ctx.beginPath();
      ctx.arc(toCanvasX(p.x, w), toCanvasY(p.y, h), p.size, 0, Math.PI * 2);
      ctx.fill();
    }

    // 3. Render Damp Patches & Spawn Drips (> 80 wetness)
    for (const [targetId, state] of dampStates.entries()) {
      const target = runtime.getTargetById(targetId);
      if (!target || !target.visible || state.wetness <= 0) continue;

      // Slowly evaporate over time
      state.wetness = Math.max(0, state.wetness - 4 * dt);
      if (state.wetness <= 0) continue;

      const b = target.getBounds();
      const bw = Math.max(1, b.right - b.left);
      const bh = Math.max(1, b.top - b.bottom);
      const centerX = (b.left + b.right) / 2 + state.relX * (bw * 0.45);
      const centerY = (b.bottom + b.top) / 2 + state.relY * (bh * 0.45);

      // Radius grows slightly as wetness spreads
      const spreadFactor = 0.4 + (state.wetness / 100) * 0.6;
      const patchRadius = Math.max(bw, bh) * state.radius * spreadFactor;

      // Draw damp gradient clipped to sprite silhouette on maskCanvas
      maskCtx.clearRect(0, 0, w, h);
      maskCtx.globalCompositeOperation = 'source-over';
      drawSpriteSilhouette(maskCtx, target, w, h);

      maskCtx.globalCompositeOperation = 'source-in';
      const gx = toCanvasX(centerX, w);
      const gy = toCanvasY(centerY, h);
      const dampGrad = maskCtx.createRadialGradient(gx, gy, 1, gx, gy, patchRadius);
      const maxAlpha = (state.wetness / 100) * 0.52;
      dampGrad.addColorStop(0, `rgba(12, 28, 52, ${maxAlpha})`);
      dampGrad.addColorStop(0.65, `rgba(18, 40, 70, ${maxAlpha * 0.7})`);
      dampGrad.addColorStop(1, 'rgba(18, 40, 70, 0)');

      maskCtx.fillStyle = dampGrad;
      maskCtx.fillRect(0, 0, w, h);

      // Composite onto main stage overlay
      ctx.drawImage(maskCanvas, 0, 0);

      // Drip particles when wetness > 80
      if (state.wetness > 80) {
        state.dripTimer += dt;
        if (state.dripTimer > 0.22 + Math.random() * 0.25) {
          state.dripTimer = 0;
          state.wetness = Math.max(0, state.wetness - 0.6);
          drips.push({
            x: centerX + (Math.random() - 0.5) * patchRadius * 0.8,
            y: centerY - patchRadius * 0.3,
            vx: 0,
            vy: -0.5,
            size: 2.5 + Math.random() * 1.2,
            alpha: 0.85
          });
        }
      }
    }

    // 4. Update & Draw Falling Drip Particles
    for (let i = drips.length - 1; i >= 0; i--) {
      const d = drips[i];
      d.vy -= 0.35; // Gravity
      d.y += d.vy;
      d.alpha -= 0.012;

      if (d.y < -h / 2 || d.alpha <= 0) {
        drips.splice(i, 1);
        continue;
      }

      const dx = toCanvasX(d.x, w);
      const dy = toCanvasY(d.y, h);

      ctx.fillStyle = `rgba(120, 215, 255, ${d.alpha})`;
      ctx.beginPath();
      // Teardrop shape
      ctx.moveTo(dx, dy - d.size * 1.6);
      ctx.bezierCurveTo(dx + d.size, dy, dx + d.size, dy + d.size, dx, dy + d.size);
      ctx.bezierCurveTo(dx - d.size, dy + d.size, dx - d.size, dy, dx, dy - d.size * 1.6);
      ctx.fill();
    }
  }

  // Hook into Scratch's step loop
  runtime.on('AFTER_EXECUTE', updateAndRender);
  runtime.on('PROJECT_STOP_ALL', () => {
    dampStates.clear();
    drips.length = 0;
    streams.clear();
    streamParticles.length = 0;
    if (overlayCtx && overlayCanvas) {
      overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    }
  });

  class DampWaterExtension {
    getInfo() {
      return {
        id: 'dampWaterPhysics',
        name: 'Damp & Water Stream',
        color1: '#1d70b8',
        color2: '#155791',
        blocks: [
          {
            opcode: 'makeSpriteDampABit',
            blockType: Scratch.BlockType.COMMAND,
            text: 'make [SPRITE] damp a bit (amount [AMOUNT])',
            arguments: {
              SPRITE: { type: Scratch.ArgumentType.STRING, menu: 'sprites' },
              AMOUNT: { type: Scratch.ArgumentType.NUMBER, defaultValue: 25 }
            }
          },
          {
            opcode: 'setSpriteDampZone',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set [SPRITE] damp spot to x% [RX] y% [RY] size [RADIUS]',
            arguments: {
              SPRITE: { type: Scratch.ArgumentType.STRING, menu: 'sprites' },
              RX: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              RY: { type: Scratch.ArgumentType.NUMBER, defaultValue: -30 },
              RADIUS: { type: Scratch.ArgumentType.NUMBER, defaultValue: 45 }
            }
          },
          {
            opcode: 'setSpriteWetness',
            blockType: Scratch.BlockType.COMMAND,
            text: 'set [SPRITE] wetness to [WETNESS]',
            arguments: {
              SPRITE: { type: Scratch.ArgumentType.STRING, menu: 'sprites' },
              WETNESS: { type: Scratch.ArgumentType.NUMBER, defaultValue: 85 }
            }
          },
          {
            opcode: 'getSpriteWetness',
            blockType: Scratch.BlockType.REPORTER,
            text: 'wetness of [SPRITE]',
            arguments: {
              SPRITE: { type: Scratch.ArgumentType.STRING, menu: 'sprites' }
            }
          },
          '---',
          {
            opcode: 'startWaterStream',
            blockType: Scratch.BlockType.COMMAND,
            text: 'run water stream [ID] from x: [X] y: [Y] speed x: [VX] y: [VY] width: [WIDTH]',
            arguments: {
              ID: { type: Scratch.ArgumentType.STRING, defaultValue: 'faucet1' },
              X: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              Y: { type: Scratch.ArgumentType.NUMBER, defaultValue: 160 },
              VX: { type: Scratch.ArgumentType.NUMBER, defaultValue: 0 },
              VY: { type: Scratch.ArgumentType.NUMBER, defaultValue: -7 },
              WIDTH: { type: Scratch.ArgumentType.NUMBER, defaultValue: 10 }
            }
          },
          {
            opcode: 'stopWaterStream',
            blockType: Scratch.BlockType.COMMAND,
            text: 'stop water stream [ID]',
            arguments: {
              ID: { type: Scratch.ArgumentType.STRING, defaultValue: 'faucet1' }
            }
          },
          {
            opcode: 'clearAllWater',
            blockType: Scratch.BlockType.COMMAND,
            text: 'dry all sprites and stop streams'
          }
        ],
        menus: {
          sprites: {
            acceptReporters: true,
            items: 'getSpriteMenu'
          }
        }
      };
    }

    makeSpriteDampABit(args) {
      const target = findTarget(Scratch.Cast.toString(args.SPRITE));
      if (!target) return;
      const state = getOrCreateDamp(target);
      const amount = Scratch.Cast.toNumber(args.AMOUNT);
      state.wetness = Math.max(0, Math.min(100, state.wetness + amount));
    }

    setSpriteDampZone(args) {
      const target = findTarget(Scratch.Cast.toString(args.SPRITE));
      if (!target) return;
      const state = getOrCreateDamp(target);
      state.relX = Math.max(-100, Math.min(100, Scratch.Cast.toNumber(args.RX))) / 100;
      state.relY = Math.max(-100, Math.min(100, Scratch.Cast.toNumber(args.RY))) / 100;
      state.radius = Math.max(5, Math.min(150, Scratch.Cast.toNumber(args.RADIUS))) / 100;
    }

    setSpriteWetness(args) {
      const target = findTarget(Scratch.Cast.toString(args.SPRITE));
      if (!target) return;
      const state = getOrCreateDamp(target);
      state.wetness = Math.max(0, Math.min(100, Scratch.Cast.toNumber(args.WETNESS)));
    }

    getSpriteWetness(args) {
      const target = findTarget(Scratch.Cast.toString(args.SPRITE));
      if (!target || !dampStates.has(target.id)) return 0;
      return Math.round(dampStates.get(target.id).wetness * 10) / 10;
    }

    startWaterStream(args) {
      const id = Scratch.Cast.toString(args.ID);
      streams.set(id, {
        x: Scratch.Cast.toNumber(args.X),
        y: Scratch.Cast.toNumber(args.Y),
        vx: Scratch.Cast.toNumber(args.VX),
        vy: Scratch.Cast.toNumber(args.VY),
        width: Math.max(2, Scratch.Cast.toNumber(args.WIDTH)),
        active: true
      });
    }

    stopWaterStream(args) {
      const id = Scratch.Cast.toString(args.ID);
      streams.delete(id);
    }

    clearAllWater() {
      dampStates.clear();
      drips.length = 0;
      streams.clear();
      streamParticles.length = 0;
    }
  }

  Scratch.extensions.register(new DampWaterExtension());
})(Scratch);
