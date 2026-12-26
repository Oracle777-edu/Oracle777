/* MediLingua — Medical Blue FX (data-skin="medical").
   Three.js: один общий WebGLRenderer на единственном canvas.mb-webgl-canvas
   (position:fixed, inset:0 — во весь экран, позади текста по_layout слотами).
   Каждый объект рисуется через scissor/viewport в прямоугольнике своего слота:
   капсула в hero, ЭКГ/ДНК в плитках показателей, органы — только из .glb моделей
   assets/medical-3d/{heart,brain,lungs}.glb (если файла нет, объект пропускается).
   Только видимое анимируется (слоты вне экрана не рендерятся), на телефонах меньше
   частиц, при prefers-reduced-motion — статичный кадр. Наведение на плитку: темп x1.2, ярче свечение.
   Цвета: #022B5C, #1F4E89, #3DA5FF и белый. */
(function () {
  'use strict';

  var SKIN = 'medical';
  var MODEL_DIR = './assets/medical-3d/';
  /* Куда ставится каждый объект: kind -> плитка и (для органов) файл модели. */
  var TILE_SLOTS = [
    { selector: '.metric-card', index: 0, kind: 'ecg' },
    { selector: '.metric-card', index: 1, kind: 'dna' },
    { selector: '.metric-card', index: 2, kind: 'brain', model: MODEL_DIR + 'brain.glb' },
    { selector: '.ml-stat', index: 2, kind: 'heart', model: MODEL_DIR + 'heart.glb' },
    { selector: '.ml-stat', index: 3, kind: 'lungs', model: MODEL_DIR + 'lungs.glb' }
  ];
  var SEEDS = { capsule: 1.3, dna: 2.7, ecg: 1.35, brain: 1.0, heart: 0.08, lungs: 0.8 };

  var reducedMotion = false;
  try { reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* noop */ }
  var isSmallScreen = function () { return window.innerWidth < 800; };

  function isActive() { return document.documentElement.dataset.skin === SKIN; }
  function rand(a, b) { return a + Math.random() * (b - a); }

  /* ---------------- движок: один renderer на все сцены ---------------- */
  var renderer = null;
  var glCanvas = null;
  var envTexture = null;
  var glowTexture = null;
  var engineFailed = false;
  var templates = {}; /* kind -> {scene, camera, fitW, fitH, update(t,dt,glow), mats} */
  var slots = [];     /* {slot, host, kind, template, time, hover, glow, aspect} */
  var slotVersion = 0; /* растёт при монтировании/размонтировании слотов */
  var rafId = 0;
  var lastTs = 0;
  var gltfLoaderPromise = null;
  var organPromises = {};

  function makeGlowTexture() {
    var c = document.createElement('canvas');
    c.width = c.height = 128;
    var ctx = c.getContext('2d');
    var g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.35, 'rgba(160,215,255,0.55)');
    g.addColorStop(1, 'rgba(61,165,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    return new THREE.CanvasTexture(c);
  }

  function makeEnvTexture() {
    var THREE = window.THREE;
    var env = new THREE.Scene();
    var geo = new THREE.SphereGeometry(10, 16, 12);
    var cols = [];
    var pos = geo.getAttribute('position');
    var top = new THREE.Color(0x3da5ff);
    var mid = new THREE.Color(0x1f4e89);
    var bot = new THREE.Color(0x06244e);
    var tmp = new THREE.Color();
    for (var i = 0; i < pos.count; i++) {
      var y = pos.getY(i) / 10;
      if (y > 0) tmp.copy(mid).lerp(top, y); else tmp.copy(mid).lerp(bot, -y);
      cols.push(tmp.r, tmp.g, tmp.b);
    }
    geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    env.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ side: THREE.BackSide, vertexColors: true })));
    var panel = new THREE.Mesh(new THREE.PlaneGeometry(7, 4), new THREE.MeshBasicMaterial());
    panel.material.color.setRGB(7, 7, 7);
    panel.position.set(-5, 6, 4);
    panel.lookAt(0, 0, 0);
    env.add(panel);
    var rim = new THREE.Mesh(new THREE.PlaneGeometry(5, 6), new THREE.MeshBasicMaterial());
    rim.material.color.setRGB(0.3, 1.1, 3);
    rim.position.set(6, -1, -4);
    rim.lookAt(0, 0, 0);
    env.add(rim);
    var pmrem = new THREE.PMREMGenerator(renderer);
    var tex = pmrem.fromScene(env, 0.03).texture;
    pmrem.dispose();
    return tex;
  }

  function ensureEngine() {
    if (renderer || engineFailed) return !!renderer;
    if (!window.THREE || !THREE.WebGLRenderer) return false;
    try {
      glCanvas = document.createElement('canvas');
      glCanvas.className = 'mb-webgl-canvas';
      glCanvas.setAttribute('aria-hidden', 'true');
      document.body.appendChild(glCanvas);
      glCanvas.addEventListener('webglcontextlost', function (ev) { ev.preventDefault(); stopLoop(); });
      glCanvas.addEventListener('webglcontextrestored', function () {
        resizeRenderer();
        if (reducedMotion) renderOnce(); else startLoop();
      });
      renderer = new THREE.WebGLRenderer({ canvas: glCanvas, alpha: true, antialias: true, powerPreference: 'low-power' });
      renderer.setClearColor(0x000000, 0);
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.15;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.localClippingEnabled = true;
      glowTexture = makeGlowTexture();
      envTexture = makeEnvTexture();
      resizeRenderer();
      return true;
    } catch (e) {
      engineFailed = true;
      if (window.console) console.warn('[medical] WebGL unavailable:', e && e.message);
      return false;
    }
  }

  function resizeRenderer() {
    if (!renderer) return;
    var dpr = Math.min(window.devicePixelRatio || 1, isSmallScreen() ? 1.75 : 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  }

  function addLights(scene, innerIntensity) {
    var THREE = window.THREE;
    scene.add(new THREE.HemisphereLight(0xffffff, 0x1f4e89, 0.85));
    var key = new THREE.DirectionalLight(0xffffff, 2.1); /* мягкий свет сверху слева */
    key.position.set(-3.5, 4.5, 5);
    scene.add(key);
    var rim = new THREE.DirectionalLight(0x3da5ff, 0.9);
    rim.position.set(3.5, -1, -4);
    scene.add(rim);
    var glow = new THREE.PointLight(0x3da5ff, innerIntensity == null ? 6 : innerIntensity, 0, 1.6);
    glow.position.set(0, 0, 2.2);
    scene.add(glow);
    return glow;
  }

  function glassMat(color, opacity, emissiveIntensity) {
    var THREE = window.THREE;
    return new THREE.MeshPhysicalMaterial({
      color: color,
      metalness: 0,
      roughness: 0.08,
      transparent: true,
      opacity: opacity,
      clearcoat: 1,
      clearcoatRoughness: 0.1,
      envMapIntensity: 1.5,
      emissive: 0x3da5ff,
      emissiveIntensity: emissiveIntensity == null ? 0.06 : emissiveIntensity,
      depthWrite: false
    });
  }

  function glowSprite(scaleX, scaleY, opacity) {
    var THREE = window.THREE;
    var m = new THREE.SpriteMaterial({
      map: glowTexture, color: 0x3da5ff, transparent: true, opacity: opacity,
      blending: THREE.AdditiveBlending, depthWrite: false
    });
    var s = new THREE.Sprite(m);
    s.scale.set(scaleX, scaleY, 1);
    return s;
  }

  function applyGlow(mats, glow) {
    for (var i = 0; i < mats.length; i++) {
      mats[i].mat.emissiveIntensity = mats[i].base * (1 + glow * 0.85);
    }
  }

  function tubeBetween(THREE, p1, p2, radius, material) {
    var dir = new THREE.Vector3().subVectors(p2, p1);
    var len = dir.length();
    var mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, len, 8), material);
    mesh.position.copy(p1).addScaledVector(dir, 0.5);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    return mesh;
  }

  function frameCamera(tpl, aspect) {
    var cam = tpl.camera;
    var vHalf = THREE.MathUtils.degToRad(cam.fov / 2);
    var distH = (tpl.fitH / 2) / Math.tan(vHalf);
    var distW = (tpl.fitW / 2) / (Math.tan(vHalf) * Math.max(aspect, 0.2));
    cam.aspect = aspect;
    cam.position.set(tpl.camX || 0, tpl.camY || 0, Math.max(distH, distW) * 1.04);
    cam.lookAt(0, 0, 0);
    cam.updateProjectionMatrix();
  }

  /* ---------------- КАПСУЛА: стеклянная, половина синяя, молекулы внутри ---------------- */
  function buildCapsule() {
    var THREE = window.THREE;
    var scene = new THREE.Scene();
    if (envTexture) scene.environment = envTexture;
    addLights(scene, 5);
    var mats = [];

    var root = new THREE.Group();
    scene.add(root);

    var halo = glowSprite(5.4, 3.6, 0.3);
    halo.position.set(0, 0, -1.5);
    root.add(halo);

    var R = 0.62, L = 1.7;
    function halfProfile(sign) {
      var pts = [];
      var arc = [];
      for (var i = 0; i <= 10; i++) {
        var a = (i / 10) * Math.PI / 2;
        arc.push(new THREE.Vector2(R * Math.cos(a), L / 2 + R * Math.sin(a)));
      }
      if (sign > 0) {
        pts.push(new THREE.Vector2(0, 0), new THREE.Vector2(R, 0), new THREE.Vector2(R, L / 2));
        arc.forEach(function (p) { pts.push(p); });
      } else {
        arc.reverse().forEach(function (p) { pts.push(new THREE.Vector2(p.x, -p.y)); });
        pts.push(new THREE.Vector2(R, -L / 2), new THREE.Vector2(R, 0), new THREE.Vector2(0, 0));
      }
      return pts;
    }
    var latheSeg = 48;
    var blueMat = glassMat(0x1f4e89, 0.8, 0.1);
    var clearMat = glassMat(0xbfe4ff, 0.2, 0.03);
    clearMat.side = THREE.DoubleSide;
    mats.push({ mat: blueMat, base: 0.1 }, { mat: clearMat, base: 0.03 });
    var blueHalf = new THREE.Mesh(new THREE.LatheGeometry(halfProfile(1), latheSeg), blueMat);
    var clearHalf = new THREE.Mesh(new THREE.LatheGeometry(halfProfile(-1), latheSeg), clearMat);
    root.add(blueHalf, clearHalf);

    /* тонкая внешняя оболочка — непрерывный блик по всей капсуле */
    var shellMat = glassMat(0xffffff, 0.09, 0.015);
    shellMat.side = THREE.DoubleSide;
    var shellPts = [];
    for (var si = 0; si <= 10; si++) {
      var sa = (si / 10) * Math.PI / 2;
      shellPts.push(new THREE.Vector2((R + 0.015) * Math.sin(sa), -(L / 2 + (R + 0.015) * Math.cos(sa))));
    }
    shellPts.push(new THREE.Vector2(R + 0.015, -L / 2), new THREE.Vector2(R + 0.015, L / 2));
    for (si = 10; si >= 0; si--) {
      var sb = (si / 10) * Math.PI / 2;
      shellPts.push(new THREE.Vector2((R + 0.015) * Math.sin(sb), L / 2 + (R + 0.015) * Math.cos(sb)));
    }
    var shell = new THREE.Mesh(new THREE.LatheGeometry(shellPts, latheSeg), shellMat);
    root.add(shell);

    var seamMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x3da5ff, emissiveIntensity: 0.55, roughness: 0.3, metalness: 0 });
    var seam = new THREE.Mesh(new THREE.TorusGeometry(R, 0.016, 8, 48), seamMat);
    seam.rotation.x = Math.PI / 2;
    root.add(seam);
    mats.push({ mat: seamMat, base: 0.55 });

    /* молекулы внутри: атомы и связи, вращаются отдельно от оболочки */
    var mol = new THREE.Group();
    root.add(mol);
    var atomDefs = [
      [-1.05, 0.0, 0.1, 0.15], [-0.72, 0.2, -0.08, 0.11], [-0.4, -0.16, 0.12, 0.13],
      [-0.08, 0.14, 0.16, 0.09], [0.24, -0.1, -0.14, 0.16], [0.58, 0.18, 0.06, 0.11],
      [0.88, -0.14, 0.1, 0.13], [1.12, 0.04, -0.06, 0.09]
    ];
    var atomMats = [
      new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x3da5ff, emissiveIntensity: 0.35, roughness: 0.25 }),
      new THREE.MeshStandardMaterial({ color: 0x3da5ff, emissive: 0x1f4e89, emissiveIntensity: 0.5, roughness: 0.3 }),
      new THREE.MeshStandardMaterial({ color: 0x1f4e89, emissive: 0x3da5ff, emissiveIntensity: 0.4, roughness: 0.35 })
    ];
    mats.push({ mat: atomMats[0], base: 0.35 }, { mat: atomMats[1], base: 0.5 }, { mat: atomMats[2], base: 0.4 });
    var atomPts = [];
    atomDefs.forEach(function (d, i) {
      var s = new THREE.Mesh(new THREE.SphereGeometry(d[3], 20, 14), atomMats[i % 3]);
      s.position.set(d[1], d[0], d[2]);
      mol.add(s);
      atomPts.push(s.position.clone());
    });
    var bondMat = new THREE.MeshStandardMaterial({ color: 0x9fd0ff, emissive: 0x3da5ff, emissiveIntensity: 0.3, roughness: 0.4 });
    mats.push({ mat: bondMat, base: 0.3 });
    [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [1, 4], [2, 5]].forEach(function (pr) {
      mol.add(tubeBetween(THREE, atomPts[pr[0]], atomPts[pr[1]], 0.026, bondMat));
    });

    /* сеть мерцающих точек и линий вокруг */
    var mobile = isSmallScreen();
    var count = mobile ? 14 : 26;
    var netBase = [], netPhase = [];
    var netPts = new THREE.Group();
    for (var ni = 0; ni < count; ni++) {
      netBase.push(new THREE.Vector3(rand(-2.3, 2.3), rand(-1.5, 1.5), -1.15 + rand(-0.25, 0.25)));
      netPhase.push(rand(0, Math.PI * 2));
    }
    var pairs = [];
    for (ni = 0; ni < count; ni++) {
      for (var nj = ni + 1; nj < count; nj++) {
        if (netBase[ni].distanceTo(netBase[nj]) < 1.7) pairs.push([ni, nj]);
      }
    }
    var linePos = new Float32Array(pairs.length * 6);
    var lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', new THREE.BufferAttribute(linePos, 3));
    var lineMat = new THREE.LineBasicMaterial({ color: 0x3da5ff, transparent: true, opacity: 0.26 });
    var lines = new THREE.LineSegments(lineGeo, lineMat);
    lines.frustumCulled = false;
    netPts.add(lines);

    var pointPos = new Float32Array(count * 3);
    var pointGeo = new THREE.BufferGeometry();
    pointGeo.setAttribute('position', new THREE.BufferAttribute(pointPos, 3));
    var pointMat = new THREE.PointsMaterial({
      map: glowTexture, color: 0xbfe4ff, size: 0.11, sizeAttenuation: true,
      transparent: true, opacity: 0.85, depthWrite: false, blending: THREE.AdditiveBlending
    });
    var points = new THREE.Points(pointGeo, pointMat);
    points.frustumCulled = false;
    netPts.add(points);
    scene.add(netPts);

    var sparks = [];
    for (var spi = 0; spi < (mobile ? 2 : 3); spi++) {
      var sp = glowSprite(0.22, 0.22, 0.85);
      sp.material.color.set(0xffffff);
      scene.add(sp);
      sparks.push(sp);
    }

    var tpl = {
      kind: 'capsule', scene: scene, camera: new THREE.PerspectiveCamera(34, 1, 0.1, 60),
      fitW: 3.7, fitH: 3.15, mats: mats,
      update: function (t, dt, glow) {
        var cyc = (Math.PI * 2) / 5;
        root.position.y = 0.1 * Math.sin(t * cyc);                    /* парение 8px за 5 c */
        root.rotation.z = -0.62 + 0.105 * Math.sin(t * cyc);          /* покачивание +-6° */
        mol.rotation.y = t * 0.5;
        mol.rotation.x = 0.18 * Math.sin(t * 0.4);
        halo.material.opacity = 0.26 + 0.09 * Math.sin(t * cyc + 1) + glow * 0.14;
        pointMat.opacity = (mobile ? 0.55 : 0.75) + 0.2 * Math.sin(t * 1.7);
        for (var i = 0; i < count; i++) {
          var b = netBase[i];
          pointPos[i * 3] = b.x + 0.14 * Math.sin(t * 0.35 + netPhase[i]);
          pointPos[i * 3 + 1] = b.y + 0.11 * Math.cos(t * 0.28 + netPhase[i] * 1.7);
          pointPos[i * 3 + 2] = b.z;
        }
        pointGeo.getAttribute('position').needsUpdate = true;
        for (var li = 0; li < pairs.length; li++) {
          var ia = pairs[li][0] * 3, ib = pairs[li][1] * 3, o = li * 6;
          linePos[o] = pointPos[ia]; linePos[o + 1] = pointPos[ia + 1]; linePos[o + 2] = pointPos[ia + 2];
          linePos[o + 3] = pointPos[ib]; linePos[o + 4] = pointPos[ib + 1]; linePos[o + 5] = pointPos[ib + 2];
        }
        lineGeo.getAttribute('position').needsUpdate = true;
        netPts.position.y = 0.05 * Math.sin(t * cyc + 0.6);
        sparks.forEach(function (s, i) {
          var a = t * 0.45 + i * 2.1;
          s.position.set(Math.cos(a) * 1.7 + root.position.x, Math.sin(a) * 1.15 + root.position.y, 0.35);
          var pulse = 0.6 + 0.4 * Math.sin(t * 2.2 + i * 1.9);
          s.material.opacity = 0.45 * pulse + glow * 0.3;
        });
        applyGlow(mats, glow);
      }
    };
    return tpl;
  }

  /* ---------------- ДНК: две стеклянные спирали, перемычки, пузырьки, блик ---------------- */
  function buildDNA() {
    var THREE = window.THREE;
    var scene = new THREE.Scene();
    if (envTexture) scene.environment = envTexture;
    addLights(scene, 5);
    var mats = [];

    var tilt = new THREE.Group();
    tilt.rotation.z = THREE.MathUtils.degToRad(20);
    scene.add(tilt);
    var spin = new THREE.Group();
    tilt.add(spin);

    var halo = glowSprite(3.2, 4.2, 0.24);
    halo.position.set(0, 0, -1);
    tilt.add(halo);

    var HEIGHT = 2.6, AMP = 0.5, TURNS = 1.7;
    function helixPoint(sign, y) {
      var a = ((y + HEIGHT / 2) / HEIGHT) * Math.PI * 2 * TURNS + (sign > 0 ? 0 : Math.PI);
      return new THREE.Vector3(Math.cos(a) * AMP, y, Math.sin(a) * AMP);
    }
    var curves = {};
    [1, -1].forEach(function (sign) {
      var pts = [];
      for (var i = 0; i <= 40; i++) pts.push(helixPoint(sign, -HEIGHT / 2 + (HEIGHT * i) / 40));
      var curve = new THREE.CatmullRomCurve3(pts);
      curves[sign] = curve;
      var mat = glassMat(sign > 0 ? 0x7cc4ff : 0x1f4e89, sign > 0 ? 0.85 : 0.92, sign > 0 ? 0.12 : 0.05);
      mats.push({ mat: mat, base: sign > 0 ? 0.12 : 0.05 });
      var tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 140, 0.058, 10), mat);
      spin.add(tube);
    });

    var rungMat = glassMat(0xbfe4ff, 0.55, 0.08);
    mats.push({ mat: rungMat, base: 0.08 });
    var ballMatA = glassMat(0xffffff, 0.9, 0.18);
    var ballMatB = glassMat(0x3da5ff, 0.9, 0.14);
    mats.push({ mat: ballMatA, base: 0.18 }, { mat: ballMatB, base: 0.14 });
    var ballGeo = new THREE.SphereGeometry(0.082, 14, 10);
    for (var r = 0; r <= 16; r++) {
      var y = -1.08 + (2.16 * r) / 16;
      var p1 = helixPoint(1, y), p2 = helixPoint(-1, y);
      spin.add(tubeBetween(THREE, p1, p2, 0.028, rungMat));
      var b1 = new THREE.Mesh(ballGeo, ballMatA); b1.position.copy(p1); spin.add(b1);
      var b2 = new THREE.Mesh(ballGeo, ballMatB); b2.position.copy(p2); spin.add(b2);
    }

    var bubbles = [];
    for (var bi = 0; bi < 8; bi++) {
      var bm = new THREE.MeshPhysicalMaterial({
        color: 0xbfe4ff, roughness: 0.05, metalness: 0, transparent: true, opacity: 0.5,
        clearcoat: 1, envMapIntensity: 1.4, emissive: 0x3da5ff, emissiveIntensity: 0.1, depthWrite: false
      });
      var bub = new THREE.Mesh(new THREE.SphereGeometry(rand(0.035, 0.09), 14, 10), bm);
      tilt.add(bub);
      bubbles.push({ mesh: bub, mat: bm, speed: rand(0.05, 0.12), off: Math.random(), ang: rand(0, Math.PI * 2), rad: rand(0.72, 1.05) });
      mats.push({ mat: bm, base: 0.1 });
    }

    var glint = glowSprite(0.42, 0.42, 0);
    glint.material.color.set(0xffffff);
    spin.add(glint);

    return {
      kind: 'dna', scene: scene, camera: new THREE.PerspectiveCamera(34, 1, 0.1, 60),
      fitW: 1.85, fitH: 2.85, mats: mats,
      update: function (t, dt, glow) {
        spin.rotation.y = -(Math.PI * 2 * t) / 12; /* оборот за 12 c вокруг длинной оси */
        halo.material.opacity = 0.2 + glow * 0.16;
        bubbles.forEach(function (b) {
          var p = (t * b.speed + b.off) % 1;
          b.mesh.position.set(
            Math.cos(b.ang + t * 0.4) * b.rad + 0.05 * Math.sin(t * 1.3 + b.off * 9),
            -1.45 + 2.9 * p,
            Math.sin(b.ang + t * 0.4) * b.rad
          );
          var fade = Math.sin(p * Math.PI);
          b.mat.opacity = 0.65 * fade;
          var s = 0.8 + p * 0.7;
          b.mesh.scale.set(s, s, s);
        });
        var u = (t % 4) / 4; /* блик по спирали раз в 4 c */
        var gp = curves[1].getPointAt(u);
        glint.position.copy(gp);
        var gs = 0.34 + 0.3 * Math.sin(u * Math.PI);
        glint.scale.set(gs, gs, 1);
        glint.material.opacity = 0.95 * Math.sin(u * Math.PI);
        applyGlow(mats, glow);
      }
    };
  }

  /* ---------------- ПУЛЬС: ЭКГ P-QRS-T на сетке, луч слева направо за 3 c ---------------- */
  function buildECG() {
    var THREE = window.THREE;
    var scene = new THREE.Scene();
    if (envTexture) scene.environment = envTexture;
    var innerGlow = addLights(scene, 3);

    /* еле заметная сетка */
    var gridPts = [];
    for (var gx = -1.35; gx <= 1.351; gx += 0.27) { gridPts.push(gx, -0.95, -0.24, gx, 0.95, -0.24); }
    for (var gy = -0.95; gy <= 0.951; gy += 0.27) { gridPts.push(-1.35, gy, -0.24, 1.35, gy, -0.24); }
    var gridGeo = new THREE.BufferGeometry();
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(gridPts, 3));
    scene.add(new THREE.LineSegments(gridGeo, new THREE.LineBasicMaterial({ color: 0x3da5ff, transparent: true, opacity: 0.16 })));

    function gauss(u, c, w) { var d = (u - c) / w; return Math.exp(-d * d); }
    function ecgY(x) {
      var period = 1.35;
      var u = ((x + 1.35) % period) / period;
      if (u < 0) u += 1;
      return 0.2 * gauss(u, 0.17, 0.05) - 0.1 * gauss(u, 0.315, 0.016) + 1.02 * gauss(u, 0.36, 0.015) - 0.2 * gauss(u, 0.412, 0.02) + 0.36 * gauss(u, 0.68, 0.065);
    }

    var N = 110;
    var pathMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x3da5ff, emissiveIntensity: 0.55, roughness: 0.25, metalness: 0 });
    var inst = new THREE.InstancedMesh(new THREE.SphereGeometry(0.04, 12, 9), pathMat, N);
    inst.frustumCulled = false;
    inst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    scene.add(inst);

    var dotMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 1.4, roughness: 0.2 });
    var dot = new THREE.Mesh(new THREE.SphereGeometry(0.068, 18, 14), dotMat);
    dot.position.z = 0.05;
    scene.add(dot);
    var dotGlow = glowSprite(0.55, 0.55, 0.8);
    dotGlow.material.color.set(0xffffff);
    scene.add(dotGlow);

    var dummy = new THREE.Object3D();
    var colFar = new THREE.Color(0x1f4e89);
    var colNear = new THREE.Color(0xbfe4ff);
    var colTmp = new THREE.Color();
    var pts = [];
    for (var i = 0; i < N; i++) {
      var x = -1.35 + (2.7 * i) / (N - 1);
      pts.push({ x: x, y: ecgY(x) });
      inst.setColorAt(i, colFar);
    }
    var rPeaks = [-1.35 + 1.35 * 0.36, -1.35 + 1.35 * 1.36];
    var prevFront = -1.35;
    var flash = 0;

    return {
      kind: 'ecg', scene: scene, camera: new THREE.PerspectiveCamera(34, 1, 0.1, 60),
      camY: 0.12, fitW: 2.95, fitH: 2.15,
      mats: [{ mat: pathMat, base: 0.55 }, { mat: dotMat, base: 1.4 }],
      update: function (t, dt, glow) {
        var p = (t % 3) / 3;                       /* цикл 3 c, слева направо */
        var front = -1.35 + 2.7 * p;
        rPeaks.forEach(function (rp) { if (prevFront < rp && front >= rp) flash = 1; });
        prevFront = front;
        flash *= Math.exp(-Math.max(dt, 0.016) * 5);
        for (var i = 0; i < N; i++) {
          var pt = pts[i];
          var on = pt.x <= front;
          var taper = on ? Math.min(1, (front - pt.x) * 3 + 0.15) : 0;
          dummy.position.set(pt.x, pt.y, 0);
          dummy.scale.setScalar(on ? (0.7 + 0.3 * taper) : 0.0001);
          dummy.updateMatrix();
          inst.setMatrixAt(i, dummy.matrix);
          var age = Math.max(0, front - pt.x);
          var f = Math.exp(-age * 1.1);
          colTmp.copy(colFar).lerp(colNear, f);
          if (!on) colTmp.copy(colFar);
          inst.setColorAt(i, colTmp);
        }
        inst.instanceMatrix.needsUpdate = true;
        if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
        var fadeEdge = Math.min(1, Math.min(p, 1 - p) * 9); /* без скачка на стыке цикла */
        var dy = ecgY(front);
        dot.position.set(front, dy, 0.05);
        var ds = (1 + flash * 0.9) * (0.6 + 0.4 * fadeEdge);
        dot.scale.setScalar(ds);
        dotGlow.position.set(front, dy, 0.12);
        var gs = 0.5 * ds + flash * 0.55 + glow * 0.12;
        dotGlow.scale.set(gs, gs, 1);
        dotGlow.material.opacity = (0.55 + flash * 0.45) * fadeEdge;
        innerGlow.intensity = 3 + flash * 14 + glow * 3;
        innerGlow.position.set(front, dy, 0.9);
        pathMat.emissiveIntensity = 0.55 * (1 + glow * 0.85) + flash * 0.7;
        dotMat.emissiveIntensity = 1.4 + flash * 2;
      }
    };
  }

  /* ---------------- Органы из GLB (если файл есть; иначе объект пропускается) ---------------- */
  function injectScript(src) {
    return new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(true); };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
  }

  function loadGLTFLoader() {
    if (!gltfLoaderPromise) {
      gltfLoaderPromise = (async function () {
        if (!window.MBMeshoptDecoder) await injectScript('./assets/medical-meshopt-decoder.js');
        if (!window.MBGLTFLoader) await injectScript('./assets/medical-gltf-loader.js');
        return window.MBGLTFLoader || null;
      })();
    }
    return gltfLoaderPromise;
  }

  function fitCameraForBox(tpl, sizeScaled) {
    tpl.fitH = Math.max(sizeScaled.y * 1.18, 0.8);
    tpl.fitW = Math.max(sizeScaled.x * 1.18, sizeScaled.z * 0.95, tpl.fitH * 0.55);
  }

  function buildOrgan(kind, model, sizeScaled) {
    var THREE = window.THREE;
    var scene = new THREE.Scene();
    if (envTexture) scene.environment = envTexture;
    addLights(scene, 5);
    var mats = [];

    var organOpacity = kind === 'brain' ? 0.55 : kind === 'lungs' ? 0.68 : 0.85; /* мозг/лёгкие полупрозрачнее: внутри видна сеть/частицы */
    var organMat = glassMat(0x5fb2ff, organOpacity, 0.07);
    mats.push({ mat: organMat, base: 0.07 });
    model.traverse(function (o) {
      if (o.isMesh) { o.material = organMat; o.frustumCulled = false; }
    });

    var root = new THREE.Group();
    scene.add(root);
    var norm = new THREE.Group();
    norm.add(model);
    root.add(norm);

    var halo = glowSprite(Math.max(sizeScaled.x * 1.7, 2.4), Math.max(sizeScaled.y * 1.5, 2), 0.22);
    halo.position.z = -1;
    root.add(halo);

    var tpl = {
      kind: kind, scene: scene, camera: new THREE.PerspectiveCamera(34, 1, 0.1, 60),
      fitW: 2.2, fitH: 2.2, mats: mats
    };
    fitCameraForBox(tpl, sizeScaled);
    tpl.size = sizeScaled;

    if (kind === 'heart') {
      var ringMat = new THREE.MeshBasicMaterial({ color: 0x3da5ff, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false });
      var ring = new THREE.Mesh(new THREE.RingGeometry(0.92, 1.0, 64), ringMat);
      ring.position.z = 0.25;
      root.add(ring);
      var atria = [], ventricles = [];
      model.traverse(function (o) {
        if (/ventricle/i.test(o.name || '')) ventricles.push(o);
        else if (/atrium|atria|auricle/i.test(o.name || '')) atria.push(o);
      });
      function bump(ph, c, w) { var d = (ph - c) / w; return Math.exp(-d * d); }
      tpl.update = function (t, dt, glow) {
        var ph = t % 0.92; /* цикл 0.92 c (~65 уд/мин), двойной удар */
        var b1 = bump(ph, 0.12, 0.055);
        var b2 = bump(ph, 0.32, 0.05);
        var s = 1 + b1 * 0.08 + b2 * 0.05;
        root.scale.set(s, 1 - b1 * 0.03 - b2 * 0.02, s);
        atria.forEach(function (o) { o.scale.setScalar(1 + bump(ph, 0.06, 0.045) * 0.05); });
        ventricles.forEach(function (o) { o.scale.setScalar(1 + bump(ph, 0.2, 0.05) * 0.07); });
        root.rotation.y = 0.14 * Math.sin((Math.PI * 2 * t) / 7); /* +-8° */
        if (ph < 0.8) {
          var rp = ph / 0.8;
          var rs = 0.7 + rp * 2.1 * Math.max(sizeScaled.x, sizeScaled.y) * 0.55;
          ring.scale.set(rs, rs, 1);
          ringMat.opacity = 0.55 * (1 - rp) * (1 - rp);
        } else { ringMat.opacity = 0; }
        organMat.emissiveIntensity = 0.07 + b1 * 0.9 + glow * 0.1;
        halo.material.opacity = 0.18 + b1 * 0.22 + glow * 0.12;
      };
    } else if (kind === 'brain') {
      /* сеть нейронов внутри полушарий */
      var nn = isSmallScreen() ? 16 : 26;
      var nodes = [];
      for (var i = 0; i < nn; i++) {
        var th = rand(0, Math.PI * 2), ph2 = Math.acos(rand(-1, 1)), rr = Math.cbrt(Math.random());
        nodes.push(new THREE.Vector3(
          Math.cos(th) * Math.sin(ph2) * rr * sizeScaled.x * 0.36,
          Math.sin(th) * Math.sin(ph2) * rr * sizeScaled.y * 0.34,
          Math.cos(ph2) * rr * sizeScaled.z * 0.36
        ));
      }
      var edges = [];
      nodes.forEach(function (p, idx) {
        var sorted = nodes.map(function (q, j) { return { j: j, d: p.distanceTo(q) }; })
          .filter(function (e) { return e.j !== idx; })
          .sort(function (a, b) { return a.d - b.d; });
        for (var k = 0; k < 2; k++) if (sorted[k]) edges.push([idx, sorted[k].j]);
      });
      var epos = [];
      edges.forEach(function (e) { epos.push(nodes[e[0]].x, nodes[e[0]].y, nodes[e[0]].z, nodes[e[1]].x, nodes[e[1]].y, nodes[e[1]].z); });
      var egeo = new THREE.BufferGeometry();
      egeo.setAttribute('position', new THREE.Float32BufferAttribute(epos, 3));
      root.add(new THREE.LineSegments(egeo, new THREE.LineBasicMaterial({ color: 0x3da5ff, transparent: true, opacity: 0.45 })));

      var nodeMeshes = nodes.map(function (p) {
        var m = new THREE.MeshBasicMaterial({ color: 0xbfe4ff, transparent: true, opacity: 0.5 });
        var mesh = new THREE.Mesh(new THREE.SphereGeometry(0.028, 10, 8), m);
        mesh.position.copy(p);
        root.add(mesh);
        return { mesh: mesh, mat: m, flash: 0 };
      });

      var spark = glowSprite(0.3, 0.3, 0.9);
      spark.material.color.set(0xffffff);
      root.add(spark);
      var sparkState = { edge: 0, p: 0, timer: 0 };

      tpl.update = function (t, dt, glow) {
        root.rotation.y = 0.26 * Math.sin((Math.PI * 2 * t) / 16); /* +-15° */
        root.rotation.x = 0.07 * Math.sin((Math.PI * 2 * t) / 11);
        sparkState.timer += dt;
        if (sparkState.timer >= 0.5) { /* импульс каждые 0.5 c по случайной связи */
          sparkState.timer = 0;
          sparkState.edge = Math.floor(Math.random() * edges.length);
          sparkState.p = 0;
        }
        sparkState.p = Math.min(1, sparkState.p + dt / 0.45);
        var e = edges[sparkState.edge] || [0, 1];
        spark.position.lerpVectors(nodes[e[0]], nodes[e[1]], sparkState.p);
        spark.material.opacity = 0.9 * Math.sin(sparkState.p * Math.PI);
        if (sparkState.p >= 1 && nodeMeshes[e[1]]) nodeMeshes[e[1]].flash = 1;
        nodeMeshes.forEach(function (n) {
          n.flash *= Math.exp(-Math.max(dt, 0.001) * 3.5);
          n.mesh.scale.setScalar(1 + n.flash * 1.8);
          n.mat.opacity = 0.45 + n.flash * 0.55;
        });
        organMat.emissiveIntensity = 0.07 + glow * 0.12;
        halo.material.opacity = 0.16 + glow * 0.14;
      };
    } else if (kind === 'lungs') {
      var pn = isSmallScreen() ? 12 : 26;
      var pGeo = new THREE.BufferGeometry();
      var pPos = new Float32Array(pn * 3);
      pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
      var pMat = new THREE.PointsMaterial({ map: glowTexture, color: 0xbfe4ff, size: 0.09, transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending });
      var points = new THREE.Points(pGeo, pMat);
      points.frustumCulled = false;
      root.add(points);
      var seeds = [];
      for (var pi = 0; pi < pn; pi++) {
        seeds.push({
          side: pi % 2 ? 1 : -1,
          speed: rand(0.5, 0.9),
          off: Math.random(),
          tx: rand(0.15, 0.42) * sizeScaled.x,
          ty: rand(-0.38, 0.05) * sizeScaled.y,
          tz: rand(-0.3, 0.3) * sizeScaled.z
        });
      }
      function smooth01(x) { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); }
      tpl.update = function (t, dt, glow) {
        var ph = t % 4; /* вдох 1.8 c, выдох 2.2 c */
        var amount;
        if (ph < 1.8) amount = smooth01(ph / 1.8);
        else amount = 1 - smooth01((ph - 1.8) / 2.2);
        var s = 1 + amount * 0.06;
        root.scale.set(s, s, s);
        root.rotation.y = 0.1 * Math.sin((Math.PI * 2 * t) / 9);
        seeds.forEach(function (sd, idx) {
          var q = (t * sd.speed * 0.22 + sd.off) % 1;
          pPos[idx * 3] = sd.side * sd.tx * q;
          pPos[idx * 3 + 1] = sizeScaled.y * 0.44 + (sd.ty - sizeScaled.y * 0.44) * q;
          pPos[idx * 3 + 2] = sd.tz * q;
        });
        pGeo.getAttribute('position').needsUpdate = true;
        pMat.opacity = 0.15 + amount * 0.6 + glow * 0.15;
        organMat.emissiveIntensity = 0.07 + amount * 0.16 + glow * 0.08;
        halo.material.opacity = 0.16 + amount * 0.12 + glow * 0.1;
      };
    }
    return tpl;
  }

  function loadOrgan(kind, url) {
    if (!organPromises[kind]) {
      organPromises[kind] = (async function () {
        var THREE = window.THREE;
        var headOk = false;
        try {
          var head = await fetch(url, { method: 'HEAD' });
          if (!head.ok) return null; /* файла модели нет — объект пропускается, без повторных запросов */
          headOk = true;
          var Loader = await loadGLTFLoader();
          if (!Loader) throw new Error('GLTFLoader unavailable');
          var loader = new Loader();
          if (window.MBMeshoptDecoder && loader.setMeshoptDecoder) loader.setMeshoptDecoder(window.MBMeshoptDecoder);
          var gltf = await loader.loadAsync(url);
          var model = gltf.scene;
          var box = new THREE.Box3().setFromObject(model);
          var size = new THREE.Vector3();
          var center = new THREE.Vector3();
          box.getSize(size);
          box.getCenter(center);
          var maxDim = Math.max(size.x, size.y, size.z) || 1;
          var s = 2 / maxDim;
          model.position.set(-center.x, -center.y, -center.z);
          var norm = new THREE.Group();
          norm.scale.setScalar(s);
          norm.add(model);
          var scaled = size.clone().multiplyScalar(s);
          var tpl = buildOrgan(kind, norm, scaled);
          return tpl;
        } catch (e) {
          if (headOk) delete organPromises[kind]; /* файл есть, но не загрузился — попробуем ещё раз при следующем опросе */
          return null; /* модель не подошла/не загрузилась — объект пропускается */
        }
      })();
    }
    return organPromises[kind];
  }

  function getTemplate(kind) {
    if (templates[kind]) return templates[kind];
    if (kind === 'capsule') templates[kind] = buildCapsule();
    else if (kind === 'dna') templates[kind] = buildDNA();
    else if (kind === 'ecg') templates[kind] = buildECG();
    return templates[kind] || null;
  }

  /* ---------------- слоты и рендер-цикл ---------------- */
  function addSlot(slotEl, host, kind, template) {
    if (!template || slotEl._mbSlot) return;
    var rec = {
      slot: slotEl, host: host, kind: kind, template: template,
      time: SEEDS[kind] || 0, hover: false, glow: 0, aspect: 0
    };
    slotEl._mbSlot = rec;
    slots.push(rec);
    slotVersion++;
    var onIn = function () { rec.hover = true; };
    var onOut = function (ev) { if (!host.contains(ev.relatedTarget)) rec.hover = false; };
    host.addEventListener('pointerenter', onIn);
    host.addEventListener('pointerleave', onOut);
  }

  function makeSlot(kind, host) {
    var el = document.createElement('div');
    el.className = 'mb-slot' + (kind === 'capsule' ? ' mb-slot-hero' : '');
    el.dataset.mbKind = kind;
    el.setAttribute('aria-hidden', 'true');
    host.appendChild(el);
    return el;
  }

  function mountCapsule() {
    var hero = document.querySelector('.dashboard-hero');
    if (!hero || hero.querySelector('.mb-slot-hero')) return;
    var tpl = getTemplate('capsule');
    if (!tpl) return;
    var copy = hero.querySelector('.hero-copy');
    var el = makeSlot('capsule', hero);
    if (copy && copy.parentNode === hero) hero.insertBefore(el, copy);
    hero.classList.add('has-mb-object');
    addSlot(el, hero, 'capsule', tpl);
  }

  function mountTiles() {
    TILE_SLOTS.forEach(function (def) {
      var host = document.querySelectorAll(def.selector)[def.index];
      if (!host || host.querySelector('.mb-slot[data-mb-kind="' + def.kind + '"]')) return;
      if (def.model) {
        loadOrgan(def.kind, def.model).then(function (tpl) {
          if (!tpl || !isActive()) return;
          if (host.querySelector('.mb-slot')) return;
          if (!host.isConnected) return;
          var el = makeSlot(def.kind, host);
          host.classList.add('has-mb-object');
          addSlot(el, host, def.kind, tpl);
          if (reducedMotion) renderOnce();
          else startLoop();
        });
      } else {
        var tpl = getTemplate(def.kind);
        if (!tpl) return;
        var el = makeSlot(def.kind, host);
        host.classList.add('has-mb-object');
        addSlot(el, host, def.kind, tpl);
      }
    });
  }

  function pruneSlots() {
    var before = slots.length;
    slots = slots.filter(function (r) {
      if (r.slot.isConnected) return true;
      delete r.slot._mbSlot;
      if (r.host) r.host.classList.remove('has-mb-object');
      return false;
    });
    if (slots.length !== before) slotVersion++;
  }

  function ensureMounted() {
    if (!ensureEngine()) return;
    document.querySelectorAll('.mb-canvas').forEach(function (c) { c.remove(); }); /* наследие Canvas2D */
    pruneSlots();
    mountCapsule();
    mountTiles();
  }

  var frameHadContent = false;
  function renderFrame(dt) {
    if (!renderer || !isActive()) return;
    pruneSlots();
    var vw = window.innerWidth, vh = window.innerHeight;
    var visible = [];
    slots.forEach(function (rec) {
      var rect = rec.slot.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8) return;
      if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) return; /* только видимое */
      var x = Math.max(0, rect.left);
      var yTop = Math.max(0, rect.top);
      var x2 = Math.min(vw, rect.right);
      var y2 = Math.min(vh, rect.bottom);
      var w = x2 - x, h = y2 - yTop;
      if (w < 8 || h < 8) return;
      visible.push({ rec: rec, x: x, yTop: yTop, w: w, h: h });
    });
    if (!visible.length && !frameHadContent) return; /* всё вне экрана и холст уже пуст — GPU не трогаем */
    renderer.setScissorTest(false);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, false);
    frameHadContent = visible.length > 0;
    visible.forEach(function (v) {
      var rec = v.rec;
      var aspect = v.w / v.h;
      if (Math.abs(aspect - rec.aspect) > 0.02) {
        rec.aspect = aspect;
        frameCamera(rec.template, aspect);
      }
      var speed = rec.hover ? 1.2 : 1;
      rec.time += dt * speed;
      rec.glow += ((rec.hover ? 1 : 0) - rec.glow) * Math.min(1, Math.max(dt, 0.001) * 6);
      rec.template.update(rec.time, dt * speed, rec.glow);
      renderer.setScissorTest(true);
      renderer.setScissor(v.x, vh - v.yTop - v.h, v.w, v.h);
      renderer.setViewport(v.x, vh - v.yTop - v.h, v.w, v.h);
      renderer.render(rec.template.scene, rec.template.camera);
      renderer.setScissorTest(false);
    });
  }

  var reducedQueued = false;
  function queueRenderOnce() {
    if (reducedQueued) return;
    reducedQueued = true;
    window.requestAnimationFrame(function () { reducedQueued = false; renderOnce(); });
  }

  function renderOnce() {
    if (!renderer || !isActive()) return;
    resizeRenderer();
    renderer.setViewport(0, 0, window.innerWidth, window.innerHeight);
    renderFrame(0);
  }

  function loop(ts) {
    if (!isActive()) { rafId = 0; return; }
    var dt = lastTs ? Math.min(0.05, Math.max(0, (ts - lastTs) / 1000)) : 0.016;
    lastTs = ts;
    renderFrame(dt);
    rafId = window.requestAnimationFrame(loop);
  }

  function startLoop() {
    if (reducedMotion || rafId || engineFailed) { if (reducedMotion) renderOnce(); return; }
    lastTs = 0;
    rafId = window.requestAnimationFrame(loop);
  }

  function stopLoop() {
    if (rafId) window.cancelAnimationFrame(rafId);
    rafId = 0;
    lastTs = 0;
  }

  /* появление блоков при скролле */
  var revealIO = null;
  var hasIO = typeof IntersectionObserver !== 'undefined';
  function setupReveal() {
    if (!hasIO || reducedMotion) return;
    if (!revealIO) {
      revealIO = new IntersectionObserver(function (list) {
        list.forEach(function (en) {
          if (en.isIntersecting) {
            en.target.classList.add('mb-in');
            revealIO.unobserve(en.target);
            var t = en.target;
            window.setTimeout(function () { t.style.transitionDelay = '0ms'; }, 950);
          }
        });
      }, { threshold: 0.12 });
    }
    document.querySelectorAll('.dashboard-hero .hero-copy, .dashboard-hero .hero-goal, .metric-card').forEach(function (el, idx) {
      if (el.dataset.mbReveal) return;
      el.dataset.mbReveal = '1';
      el.style.transitionDelay = (idx % 4) * 90 + 'ms';
      revealIO.observe(el);
    });
  }

  function applyState() {
    if (isActive()) {
      ensureMounted();
      setupReveal();
      if (reducedMotion) renderOnce();
      else startLoop();
    } else {
      stopLoop();
    }
  }

  var applyQueued = false;
  function scheduleApply() {
    if (applyQueued) return;
    applyQueued = true;
    window.requestAnimationFrame(function () { applyQueued = false; applyState(); });
  }

  try {
    new MutationObserver(scheduleApply).observe(document.documentElement, { attributes: true, attributeFilter: ['data-skin'] });
  } catch (e) { /* noop */ }
  window.addEventListener('resize', function () {
    resizeRenderer();
    if (reducedMotion) queueRenderOnce();
    scheduleApply();
  }, { passive: true });
  window.addEventListener('scroll', function () {
    if (reducedMotion) queueRenderOnce();
  }, { passive: true });

  /* React рисует дашборд не сразу и может перемонтировать его при навигации.
     В reduced-motion статичный кадр перерисовываем только когда состав слотов
     изменился (раньше — каждые 600 мс без нужды); в скрытой вкладке не работаем. */
  var lastReducedVersion = -1;
  window.setInterval(function () {
    if (!isActive() || document.hidden) return;
    ensureMounted();
    if (reducedMotion && slotVersion !== lastReducedVersion) {
      lastReducedVersion = slotVersion;
      renderOnce();
    }
  }, 600);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && isActive()) {
      if (reducedMotion) queueRenderOnce();
      else startLoop();
    }
  });

  /* Three.js может подключаться скриптом перед этим файлом; на всякий случай ждём его появления */
  if (!window.THREE) {
    var tries = 0;
    var waitTimer = window.setInterval(function () {
      tries++;
      if (window.THREE || tries > 20) {
        window.clearInterval(waitTimer);
        applyState();
      }
    }, 300);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', applyState);
  else applyState();
})();
