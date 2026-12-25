/* MediLingua — Medical Blue FX, этап 1.
   Анимации только при html[data-skin="medical"]:
   1) герой: стеклянная капсула с молекулами + мерцающая сеть точек/линий;
   2) блок показателей: вращающаяся спираль ДНК + всплывающие пузырьки.
   Canvas 2D с объёмными градиентами. Пауза вне экрана, меньше частиц на мобильных,
   статичный кадр при prefers-reduced-motion. */
(function () {
  'use strict';

  var SKIN = 'medical';
  var DPR_CAP = 2;
  var reducedMotion = false;
  try { reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* noop */ }
  var finePointer = false;
  try { finePointer = window.matchMedia('(pointer: fine)').matches; } catch (e) { /* noop */ }
  var hasIO = typeof IntersectionObserver !== 'undefined';

  function isActive() { return document.documentElement.dataset.skin === SKIN; }
  function rand(a, b) { return a + Math.random() * (b - a); }

  /* ---------------- canvas sizing ---------------- */
  function fitCanvas(cv) {
    var host = cv.parentElement;
    if (!host) return null;
    var w = cv.clientWidth || host.clientWidth || 0;
    var h = cv.clientHeight || host.clientHeight || 0;
    if (!w || !h) return null;
    var dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);
    var bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
    var ctx = cv.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx: ctx, w: w, h: h };
  }

  function capsulePath(ctx, L, W) {
    var x = -L / 2, y = -W / 2, r = W / 2;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') { ctx.roundRect(x, y, L, W, r); return; }
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + L - r, y); ctx.arc(x + L - r, y + r, r, -Math.PI / 2, Math.PI / 2);
    ctx.lineTo(x + r, y + W); ctx.arc(x + r, y + r, r, Math.PI / 2, Math.PI * 1.5);
    ctx.closePath();
  }

  /* ---------------- герой: сеть + капсула ---------------- */
  var CAP_NODES = [
    { x: 0.16, y: 0.50, r: 10 }, { x: 0.33, y: 0.34, r: 6 }, { x: 0.40, y: 0.64, r: 5 },
    { x: 0.55, y: 0.44, r: 8 }, { x: 0.67, y: 0.60, r: 6 }, { x: 0.81, y: 0.40, r: 7 },
    { x: 0.73, y: 0.71, r: 4 }, { x: 0.27, y: 0.66, r: 4 }
  ];
  var CAP_LINKS = [[0, 1], [0, 7], [1, 3], [7, 2], [2, 4], [3, 4], [3, 5], [4, 6], [5, 6], [1, 2]];

  function makeHeroState(w, h) {
    var mobile = w < 760;
    var count = mobile ? 26 : Math.max(30, Math.min(64, Math.round((w * h) / 24000)));
    var pts = [];
    for (var i = 0; i < count; i++) {
      pts.push({ x: Math.random() * w, y: Math.random() * h, vx: rand(-0.14, 0.14), vy: rand(-0.10, 0.10), r: rand(0.8, 2.2), ph: rand(0, 6.28) });
    }
    return { pts: pts, mx: 0, my: 0, tx: 0, ty: 0, mobile: mobile };
  }

  function drawHero(st, fit, t) {
    var ctx = fit.ctx, w = fit.w, h = fit.h;
    ctx.clearRect(0, 0, w, h);

    /* сеть точек и линий */
    var i, j, p, q;
    for (i = 0; i < st.pts.length; i++) {
      p = st.pts[i];
      if (!reducedMotion) {
        p.x += p.vx; p.y += p.vy;
        if (p.x < -6) p.x = w + 6; if (p.x > w + 6) p.x = -6;
        if (p.y < -6) p.y = h + 6; if (p.y > h + 6) p.y = -6;
      }
    }
    ctx.lineWidth = 1;
    for (i = 0; i < st.pts.length; i++) {
      p = st.pts[i];
      for (j = i + 1; j < st.pts.length; j++) {
        q = st.pts[j];
        var dx = p.x - q.x, dy = p.y - q.y, d2 = dx * dx + dy * dy;
        if (d2 < 16900) { /* 130px */
          ctx.strokeStyle = 'rgba(124,196,255,' + (0.16 * (1 - d2 / 16900)).toFixed(3) + ')';
          ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        }
      }
    }
    for (i = 0; i < st.pts.length; i++) {
      p = st.pts[i];
      var tw = 0.35 + 0.65 * Math.abs(Math.sin(t * 0.0011 + p.ph));
      ctx.fillStyle = 'rgba(160,215,255,' + (0.55 * tw).toFixed(3) + ')';
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 6.2832); ctx.fill();
    }

    /* капсула */
    st.mx += (st.tx - st.mx) * 0.045;
    st.my += (st.ty - st.my) * 0.045;
    var L = st.mobile ? w * 0.62 : Math.min(w * 0.46, 500);
    var W = L * 0.36;
    var cx = w * (st.mobile ? 0.60 : 0.71) + st.mx * 16;
    var cy = h * 0.52 + Math.sin(t * 0.00055) * 10 + st.my * 10;
    var rot = -0.42 + Math.sin(t * 0.00023) * 0.06 + st.mx * 0.05;

    var halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, L * 0.78);
    halo.addColorStop(0, 'rgba(61,165,255,0.20)');
    halo.addColorStop(1, 'rgba(61,165,255,0)');
    ctx.fillStyle = halo;
    ctx.fillRect(cx - L * 0.8, cy - L * 0.8, L * 1.6, L * 1.6);

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    if (st.mobile) ctx.globalAlpha = 0.8;

    capsulePath(ctx, L, W);
    var body = ctx.createLinearGradient(0, -W / 2, 0, W / 2);
    body.addColorStop(0, 'rgba(215,240,255,0.34)');
    body.addColorStop(0.45, 'rgba(140,200,255,0.13)');
    body.addColorStop(1, 'rgba(70,150,240,0.26)');
    ctx.fillStyle = body; ctx.fill();

    /* внутреннее наполнение: две половины */
    ctx.save();
    capsulePath(ctx, L, W); ctx.clip();
    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    ctx.fillRect(-L / 2, -W / 2, L / 2, W);
    ctx.fillStyle = 'rgba(61,165,255,0.10)';
    ctx.fillRect(0, -W / 2, L / 2, W);
    /* молекулы внутри */
    var nodes = CAP_NODES, k;
    ctx.lineWidth = 1.3;
    for (k = 0; k < CAP_LINKS.length; k++) {
      var a = nodes[CAP_LINKS[k][0]], b = nodes[CAP_LINKS[k][1]];
      ctx.strokeStyle = 'rgba(190,228,255,0.55)';
      ctx.beginPath();
      ctx.moveTo(-L / 2 + a.x * L, -W / 2 + a.y * W);
      ctx.lineTo(-L / 2 + b.x * L, -W / 2 + b.y * W);
      ctx.stroke();
    }
    for (k = 0; k < nodes.length; k++) {
      var n = nodes[k], nx = -L / 2 + n.x * L, ny = -W / 2 + n.y * W;
      var pulse = 1 + 0.12 * Math.sin(t * 0.0016 + k * 1.7);
      var rr2 = n.r * pulse * (W / 150 + 0.55);
      var g = ctx.createRadialGradient(nx - rr2 * 0.35, ny - rr2 * 0.35, rr2 * 0.1, nx, ny, rr2);
      g.addColorStop(0, 'rgba(255,255,255,0.98)');
      g.addColorStop(0.45, 'rgba(156,210,255,0.75)');
      g.addColorStop(1, 'rgba(45,130,235,0.9)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(nx, ny, rr2, 0, 6.2832); ctx.fill();
    }
    /* блик */
    if (typeof ctx.ellipse === 'function') {
      ctx.save();
      ctx.translate(-L * 0.08, -W * 0.30);
      ctx.rotate(0.18);
      var hl = ctx.createRadialGradient(0, 0, 0, 0, 0, L * 0.30);
      hl.addColorStop(0, 'rgba(255,255,255,0.55)');
      hl.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = hl;
      ctx.beginPath(); ctx.ellipse(0, 0, L * 0.30, W * 0.14, 0, 0, 6.2832); ctx.fill();
      ctx.restore();
    }
    ctx.restore();

    capsulePath(ctx, L, W);
    ctx.strokeStyle = 'rgba(175,218,255,0.65)';
    ctx.lineWidth = 1.3; ctx.stroke();
    /* стык половинок */
    ctx.strokeStyle = 'rgba(200,232,255,0.35)';
    ctx.beginPath(); ctx.moveTo(0, -W / 2 + 3); ctx.lineTo(0, W / 2 - 3); ctx.stroke();
    ctx.restore();
    ctx.globalAlpha = 1;

    /* спутники-точки вокруг капсулы */
    for (var s2 = 0; s2 < 3; s2++) {
      var ang = t * 0.00032 * (s2 % 2 ? -1 : 1) + s2 * 2.1;
      var ox = cx + Math.cos(ang) * L * 0.58, oy = cy + Math.sin(ang) * W * 1.05;
      var sg = ctx.createRadialGradient(ox, oy, 0, ox, oy, 7);
      sg.addColorStop(0, 'rgba(255,255,255,0.95)');
      sg.addColorStop(1, 'rgba(61,165,255,0)');
      ctx.fillStyle = sg;
      ctx.beginPath(); ctx.arc(ox, oy, 7, 0, 6.2832); ctx.fill();
    }
  }

  /* ---------------- ДНК + пузырьки ---------------- */
  function makeDnaState(w, h) {
    var mobile = Math.min(w, h) < 200;
    var count = mobile ? 8 : 16;
    var bubbles = [];
    for (var i = 0; i < count; i++) {
      bubbles.push({ x: Math.random(), y: Math.random(), v: rand(0.00022, 0.0006), r: rand(1.4, 4.6), ph: rand(0, 6.28) });
    }
    return { bubbles: bubbles, mobile: mobile };
  }

  function drawDna(st, fit, t) {
    var ctx = fit.ctx, w = fit.w, h = fit.h;
    ctx.clearRect(0, 0, w, h);
    var horizontal = w > h * 1.15;
    var len = horizontal ? w : h;
    var cross = horizontal ? h : w;
    var pad = len * 0.06;
    var amp = Math.min(cross * 0.33, horizontal ? 40 : 66);
    var N = horizontal ? 36 : 46;
    var twist = horizontal ? (Math.PI * 2) / 8 : (Math.PI * 2) / 6.5;
    var phase = t * 0.00042;
    var baseR = st.mobile ? 3.4 : 4.6;

    /* мягкая полоса-подложка */
    var band;
    if (horizontal) {
      band = ctx.createLinearGradient(0, 0, 0, h);
      band.addColorStop(0, 'rgba(61,165,255,0)');
      band.addColorStop(0.5, 'rgba(61,165,255,0.10)');
      band.addColorStop(1, 'rgba(61,165,255,0)');
      ctx.fillStyle = band; ctx.fillRect(0, 0, w, h);
    } else {
      band = ctx.createLinearGradient(0, 0, w, 0);
      band.addColorStop(0, 'rgba(61,165,255,0)');
      band.addColorStop(0.5, 'rgba(61,165,255,0.10)');
      band.addColorStop(1, 'rgba(61,165,255,0)');
      ctx.fillStyle = band; ctx.fillRect(0, 0, w, h);
    }

    var items = [];
    var i;
    for (i = 0; i < N; i++) {
      var fr = N === 1 ? 0 : i / (N - 1);
      var pos = pad + (len - 2 * pad) * fr;
      var a = phase + i * twist;
      var off1 = Math.cos(a) * amp, off2 = -off1;
      var d1 = Math.sin(a), d2 = -d1;
      var x1, y1, x2, y2;
      if (horizontal) { x1 = pos; y1 = cross / 2 + off1; x2 = pos; y2 = cross / 2 + off2; }
      else { x1 = cross / 2 + off1; y1 = pos; x2 = cross / 2 + off2; y2 = pos; }
      items.push({ x: x1, y: y1, d: d1, s: 1 });
      items.push({ x: x2, y: y2, d: d2, s: 2, rung: i % 2 === 0 });
      if (i % 2 === 0) items.push({ rungLine: true, x1: x1, y1: y1, x2: x2, y2: y2, d: (d1 + d2) / 2 });
    }
    items.sort(function (p, q) { return p.d - q.d; });

    /* нити-спирали под сферами */
    ctx.lineWidth = 1.4;
    for (var sN = 1; sN <= 2; sN++) {
      ctx.strokeStyle = sN === 1 ? 'rgba(150,208,255,0.5)' : 'rgba(90,170,255,0.5)';
      ctx.beginPath();
      var started = false;
      for (i = 0; i < N; i++) {
        var pos2 = pad + (len - 2 * pad) * (N === 1 ? 0 : i / (N - 1));
        var a2 = phase + i * twist;
        var off = (sN === 1 ? 1 : -1) * Math.cos(a2) * amp;
        var px, py;
        if (horizontal) { px = pos2; py = cross / 2 + off; } else { px = cross / 2 + off; py = pos2; }
        if (!started) { ctx.moveTo(px, py); started = true; } else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    for (i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.rungLine) {
        ctx.strokeStyle = 'rgba(125,195,255,0.34)';
        ctx.lineWidth = 1.1;
        ctx.beginPath(); ctx.moveTo(it.x1, it.y1); ctx.lineTo(it.x2, it.y2); ctx.stroke();
        continue;
      }
      var dn = (it.d + 1) / 2; /* 0 дальняя — 1 ближняя */
      var r = baseR * (0.62 + 0.55 * dn);
      if (dn > 0.72) {
        ctx.fillStyle = 'rgba(61,165,255,0.20)';
        ctx.beginPath(); ctx.arc(it.x, it.y, r * 2.1, 0, 6.2832); ctx.fill();
      }
      var g = ctx.createRadialGradient(it.x - r * 0.35, it.y - r * 0.35, r * 0.12, it.x, it.y, r);
      g.addColorStop(0, 'rgba(255,255,255,0.98)');
      g.addColorStop(0.42, it.s === 1 ? 'rgba(168,216,255,0.92)' : 'rgba(110,180,255,0.92)');
      g.addColorStop(1, it.s === 1 ? 'rgba(50,135,235,0.96)' : 'rgba(28,105,210,0.96)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(it.x, it.y, r, 0, 6.2832); ctx.fill();
    }

    /* пузырьки */
    for (i = 0; i < st.bubbles.length; i++) {
      var b = st.bubbles[i];
      if (!reducedMotion) {
        b.y -= b.v * 16;
        if (b.y < -0.05) { b.y = 1.05; b.x = Math.random(); }
      }
      var bx = (horizontal ? b.x * w : b.x * w) + Math.sin(t * 0.001 + b.ph) * 4;
      var by = horizontal ? ((1 - b.y) * h * 0.96 + 2) : (1 - b.y) * h;
      ctx.strokeStyle = 'rgba(170,220,255,0.5)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(bx, by, b.r, 0, 6.2832); ctx.stroke();
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.beginPath(); ctx.arc(bx - b.r * 0.3, by - b.r * 0.3, Math.max(0.7, b.r * 0.28), 0, 6.2832); ctx.fill();
    }
  }

  /* ---------------- реестр и жизненный цикл ---------------- */
  var entries = [];

  function frame(entry, t) {
    var fit = fitCanvas(entry.canvas);
    if (!fit) return;
    var key = fit.w + 'x' + fit.h;
    if (entry.stateKey !== key) {
      entry.state = entry.kind === 'hero' ? makeHeroState(fit.w, fit.h) : makeDnaState(fit.w, fit.h);
      entry.stateKey = key;
    }
    if (entry.kind === 'hero') drawHero(entry.state, fit, t);
    else drawDna(entry.state, fit, t);
  }

  function start(entry) {
    if (entry.raf || reducedMotion) return;
    var step = function (t) {
      if (!isActive() || !entry.visible) { entry.raf = 0; return; }
      frame(entry, t || 0);
      entry.raf = window.requestAnimationFrame(step);
    };
    entry.raf = window.requestAnimationFrame(step);
  }
  function stop(entry) {
    if (entry.raf) { window.cancelAnimationFrame(entry.raf); entry.raf = 0; }
  }
  function drawOnce(entry) {
    if (entry.canvas.isConnected) frame(entry, 1400);
  }

  function register(cv, kind, host) {
    if (cv._mbReg) return;
    cv._mbReg = true;
    var entry = { canvas: cv, kind: kind, host: host, visible: !hasIO, raf: 0, state: null, stateKey: '' };
    entries.push(entry);
    if (hasIO) {
      var io = new IntersectionObserver(function (list) {
        entry.visible = !!list[0].isIntersecting;
        if (entry.visible && isActive()) { if (reducedMotion) drawOnce(entry); else start(entry); }
        else stop(entry);
      }, { threshold: 0.02 });
      io.observe(host);
    }
    if (kind === 'hero' && finePointer) {
      host.addEventListener('pointermove', function (ev) {
        var r = host.getBoundingClientRect();
        if (!r.width || !r.height) return;
        entry.state && (entry.state.tx = ((ev.clientX - r.left) / r.width - 0.5) * 2);
        entry.state && (entry.state.ty = ((ev.clientY - r.top) / r.height - 0.5) * 2);
      }, { passive: true });
    }
    if (reducedMotion) drawOnce(entry);
    else if (entry.visible && isActive()) start(entry);
  }

  function mountHero() {
    var hero = document.querySelector('.dashboard-hero');
    if (!hero || hero.querySelector('.mb-hero-canvas')) return;
    var cv = document.createElement('canvas');
    cv.className = 'mb-canvas mb-hero-canvas';
    cv.setAttribute('aria-hidden', 'true');
    hero.prepend(cv);
    register(cv, 'hero', hero);
  }
  function mountDna() {
    var grid = document.querySelector('.metric-grid');
    if (!grid || grid.querySelector('.mb-dna-canvas')) return;
    var cv = document.createElement('canvas');
    cv.className = 'mb-canvas mb-dna-canvas';
    cv.setAttribute('aria-hidden', 'true');
    grid.prepend(cv);
    register(cv, 'dna', grid);
  }
  function ensureMounted() { mountHero(); mountDna(); }

  /* появление блоков при скролле */
  var revealIO = null;
  function setupReveal() {
    if (!hasIO || reducedMotion) return;
    if (!revealIO) {
      revealIO = new IntersectionObserver(function (list) {
        list.forEach(function (en) {
          if (en.isIntersecting) { en.target.classList.add('mb-in'); revealIO.unobserve(en.target); }
        });
      }, { threshold: 0.12 });
    }
    var targets = document.querySelectorAll('.dashboard-hero .hero-copy, .dashboard-hero .hero-goal, .metric-card');
    targets.forEach(function (el, idx) {
      if (el.dataset.mbReveal) return;
      el.dataset.mbReveal = '1';
      el.style.transitionDelay = (idx % 4) * 90 + 'ms';
      revealIO.observe(el);
    });
  }

  function applyState() {
    var on = isActive();
    if (on) {
      ensureMounted();
      setupReveal();
      entries.forEach(function (en) {
        if (reducedMotion) drawOnce(en);
        else if (en.visible) start(en);
      });
    } else {
      entries.forEach(stop);
    }
  }

  function scheduleApply() {
    if (applyState._queued) return;
    applyState._queued = true;
    window.requestAnimationFrame(function () { applyState._queued = false; applyState(); });
  }

  try {
    new MutationObserver(scheduleApply).observe(document.documentElement, { attributes: true, attributeFilter: ['data-skin'] });
  } catch (e) { /* noop */ }
  window.addEventListener('resize', scheduleApply, { passive: true });

  /* React рисует дашборд не сразу — дозагружаем канвасы, когда появятся секции */
  var poll = window.setInterval(function () {
    if (!isActive()) return;
    ensureMounted();
    if (document.querySelector('.mb-hero-canvas') && document.querySelector('.mb-dna-canvas')) {
      window.clearInterval(poll);
    }
  }, 450);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', applyState);
  else applyState();
})();
