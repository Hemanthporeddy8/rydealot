// =========================================================================
// RYDEALOT SUPERMAPS — 3D RYDO NAVIGATION MASCOT LAYER (Three.js + MapLibre)
// Renders Rydo in true 3D directly on the MapLibre WebGL canvas at screen-
// constant Google Maps scale, with Car, Bike & Walk animations and smooth
// path-following alignment.
// =========================================================================

import * as THREE from 'three';

const LAYER_ID = 'rydo-3d-mascot-layer';

// Pre-allocated math helpers (zero GC inside render loop)
const _mvpMat4 = new THREE.Matrix4();
const _localMat4 = new THREE.Matrix4();
const _rotXMat4 = new THREE.Matrix4().makeRotationX(Math.PI / 2);
const _rotZMat4 = new THREE.Matrix4();
const _scaleVec3 = new THREE.Vector3();

function detectSoftwareWebGL() {
  try {
    const probeCanvas = document.createElement('canvas');
    const gl = probeCanvas.getContext('webgl2') || probeCanvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch (e) {
    return false;
  }
}

function shortestAngleDiff(fromDeg, toDeg) {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

function haversineMeters(lng1, lat1, lng2, lat2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function computeBearingDeg(lng1, lat1, lng2, lat2) {
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const dLam = (lng2 - lng1) * Math.PI / 180;
  const y = Math.sin(dLam) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function createSoftShadowTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(64, 64, 10, 64, 64, 60);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.58)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.25)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createMaterialsLibrary() {
  const shadowTex = createSoftShadowTexture();
  // Balanced roughness/metalness tuned for direct + hemisphere lighting (no envMap FBO needed)
  return {
    shadowTex,
    shadowMat: new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.88,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1
    }),
    pointerRingMat: new THREE.MeshBasicMaterial({
      color: 0x06b6d4,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2
    }),
    pointerHaloMat: new THREE.MeshBasicMaterial({
      color: 0x06b6d4,
      transparent: true,
      opacity: 0.26,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1
    }),
    // Rydo character materials
    furTan: new THREE.MeshStandardMaterial({ color: 0xedd9b8, roughness: 0.72, metalness: 0.04 }),
    furBrown: new THREE.MeshStandardMaterial({ color: 0x6b4f3a, roughness: 0.78, metalness: 0.04 }),
    stripeDark: new THREE.MeshStandardMaterial({ color: 0x2a1812, roughness: 0.72, metalness: 0.04 }),
    nosePink: new THREE.MeshStandardMaterial({ color: 0xf48fb1, roughness: 0.35, metalness: 0.05 }),
    eyeBlack: new THREE.MeshStandardMaterial({ color: 0x09090b, roughness: 0.12, metalness: 0.15 }),
    eyeCatchlight: new THREE.MeshBasicMaterial({ color: 0xffffff }),
    jacketMaroon: new THREE.MeshStandardMaterial({ color: 0x9f1239, roughness: 0.52, metalness: 0.1 }),
    helmetMaroon: new THREE.MeshStandardMaterial({ color: 0x881337, roughness: 0.35, metalness: 0.18 }),
    goldMetal: new THREE.MeshStandardMaterial({ color: 0xfbbf24, roughness: 0.28, metalness: 0.45, emissive: 0x78350f, emissiveIntensity: 0.18 }),
    goggleLens: new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.15, metalness: 0.35, transparent: true, opacity: 0.9 }),
    // Vehicles
    carTealPaint: new THREE.MeshStandardMaterial({ color: 0x14b8a6, roughness: 0.26, metalness: 0.22 }),
    carRoofCream: new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.3, metalness: 0.08 }),
    carGlass: new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.15, metalness: 0.2, transparent: true, opacity: 0.65 }),
    scooterMaroon: new THREE.MeshStandardMaterial({ color: 0xbe123c, roughness: 0.26, metalness: 0.25 }),
    rubberTire: new THREE.MeshStandardMaterial({ color: 0x18181b, roughness: 0.88, metalness: 0.05 }),
    chromeTrim: new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.24, metalness: 0.5 }),
    headlightGlow: new THREE.MeshStandardMaterial({ color: 0xfef3c7, emissive: 0xfde047, emissiveIntensity: 1.6, roughness: 0.18 }),
    headlightConeMat: new THREE.MeshBasicMaterial({ color: 0xfef08a, transparent: true, opacity: 0.2, depthWrite: false, side: THREE.DoubleSide }),
    taillightGlow: new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xdc2626, emissiveIntensity: 1.2, roughness: 0.2 })
  };
}

// Build composite procedural Rydo head + helmet + goggles + jacket torso
function buildRydoUpperBody(mats, options = {}) {
  const upper = new THREE.Group();
  const scale = options.scale || 1;
  upper.scale.setScalar(scale);

  // Torso (maroon jacket + gold collar/emblem)
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 0.34, 8, 16), mats.jacketMaroon);
  torso.position.set(0, 0.38, 0);
  upper.add(torso);

  const chestPatch = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.14, 0.06), mats.goldMetal);
  chestPatch.position.set(0.11, 0.42, -0.31);
  upper.add(chestPatch);

  const collar = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.045, 8, 18), mats.goldMetal);
  collar.rotation.x = Math.PI / 2;
  collar.position.set(0, 0.64, 0);
  upper.add(collar);

  // Head assembly
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.98, -0.02);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.42, 20, 18), mats.furTan);
  head.scale.set(1.06, 0.95, 1.0);
  headGroup.add(head);

  // Muzzle + pink nose
  const muzzle = new THREE.Mesh(new THREE.SphereGeometry(0.18, 14, 12), mats.furTan);
  muzzle.scale.set(1.0, 0.82, 1.15);
  muzzle.position.set(0, -0.08, -0.36);
  headGroup.add(muzzle);

  const nose = new THREE.Mesh(new THREE.SphereGeometry(0.065, 10, 10), mats.nosePink);
  nose.position.set(0, -0.03, -0.52);
  headGroup.add(nose);

  // Sugar glider forehead stripe
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.28, 0.14), mats.stripeDark);
  stripe.position.set(0, 0.16, -0.34);
  headGroup.add(stripe);

  // Big glossy eyes + catchlights (facing -Z)
  [-1, 1].forEach((side) => {
    const eyePatch = new THREE.Mesh(new THREE.SphereGeometry(0.14, 12, 12), mats.stripeDark);
    eyePatch.scale.set(1.05, 1.15, 0.5);
    eyePatch.position.set(side * 0.18, 0.06, -0.36);
    headGroup.add(eyePatch);

    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.105, 14, 14), mats.eyeBlack);
    eye.position.set(side * 0.18, 0.06, -0.39);
    headGroup.add(eye);

    const glint = new THREE.Mesh(new THREE.SphereGeometry(0.028, 8, 8), mats.eyeCatchlight);
    glint.position.set(side * 0.18 - 0.03, 0.10, -0.485);
    headGroup.add(glint);
  });

  // Maroon velvet helmet + gold rim trim + aviator goggles
  const helmet = new THREE.Mesh(
    new THREE.SphereGeometry(0.46, 20, 16, 0, Math.PI * 2, 0, Math.PI * 0.62),
    mats.helmetMaroon
  );
  helmet.rotation.x = 0.16;
  helmet.position.set(0, 0.04, 0.03);
  headGroup.add(helmet);

  const helmetTrim = new THREE.Mesh(new THREE.TorusGeometry(0.445, 0.034, 8, 24), mats.goldMetal);
  helmetTrim.rotation.x = Math.PI / 2 + 0.16;
  helmetTrim.position.set(0, 0.03, 0.02);
  headGroup.add(helmetTrim);

  // Goggles perched on helmet brow
  [-1, 1].forEach((side) => {
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.105, 0.024, 8, 16), mats.goldMetal);
    rim.position.set(side * 0.13, 0.30, -0.37);
    rim.rotation.x = -0.32;
    headGroup.add(rim);

    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.03, 14), mats.goggleLens);
    lens.rotation.x = Math.PI / 2 - 0.32;
    lens.position.set(side * 0.13, 0.30, -0.37);
    headGroup.add(lens);
  });

  // Helmet antenna finial
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.02, 0.18, 8), mats.goldMetal);
  stem.position.set(0, 0.56, 0.05);
  headGroup.add(stem);
  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.042, 10, 10), mats.jacketMaroon);
  tip.position.set(0, 0.66, 0.05);
  headGroup.add(tip);

  upper.add(headGroup);
  return { upper, headGroup };
}

function buildWheelMesh(mats, radius, width) {
  const wheel = new THREE.Group();
  const tire = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, width, 18), mats.rubberTire);
  tire.rotation.z = Math.PI / 2;
  wheel.add(tire);

  const rim = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.62, radius * 0.62, width + 0.02, 12), mats.goldMetal);
  rim.rotation.z = Math.PI / 2;
  wheel.add(rim);

  const hub = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.22, radius * 0.22, width + 0.04, 10), mats.chromeTrim);
  hub.rotation.z = Math.PI / 2;
  wheel.add(hub);
  return wheel;
}

function buildCarModel(mats) {
  const root = new THREE.Group();
  const chassis = new THREE.Group();
  root.add(chassis);

  // Sculpted compact hatchback hull using ExtrudeGeometry (car faces -Z)
  const hullShape = new THREE.Shape();
  hullShape.moveTo(-1.05, 0.28);
  hullShape.lineTo(1.08, 0.28);
  hullShape.quadraticCurveTo(1.18, 0.28, 1.18, 0.45);
  hullShape.lineTo(1.12, 0.80);
  hullShape.quadraticCurveTo(0.88, 0.92, 0.62, 0.95);
  hullShape.lineTo(0.32, 1.46);
  hullShape.lineTo(-0.56, 1.46);
  hullShape.lineTo(-0.88, 0.92);
  hullShape.quadraticCurveTo(-1.12, 0.88, -1.16, 0.66);
  hullShape.lineTo(-1.16, 0.42);
  hullShape.quadraticCurveTo(-1.16, 0.28, -1.05, 0.28);

  const hullGeo = new THREE.ExtrudeGeometry(hullShape, {
    depth: 1.42,
    bevelEnabled: true,
    bevelThickness: 0.14,
    bevelSize: 0.10,
    bevelSegments: 3
  });
  hullGeo.center();
  const hull = new THREE.Mesh(hullGeo, mats.carTealPaint);
  hull.rotation.y = Math.PI / 2;
  hull.position.set(0, 0.88, 0);
  chassis.add(hull);

  // White cabin roof cap
  const roof = new THREE.Mesh(new THREE.BoxGeometry(1.36, 0.14, 1.16), mats.carRoofCream);
  roof.position.set(0, 1.54, 0.14);
  chassis.add(roof);

  // Tinted windshield
  const windshield = new THREE.Mesh(new THREE.BoxGeometry(1.26, 0.46, 0.08), mats.carGlass);
  windshield.position.set(0, 1.24, -0.58);
  windshield.rotation.x = -0.45;
  chassis.add(windshield);

  // Rydo peeking out of open-top cabin / waving cheerfully while driving
  const { upper, headGroup } = buildRydoUpperBody(mats, { scale: 0.88 });
  upper.position.set(0, 1.06, 0.04);
  chassis.add(upper);

  const wavingArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.26, 6, 10), mats.jacketMaroon);
  wavingArm.position.set(-0.44, 1.46, -0.05);
  wavingArm.rotation.z = 0.65;
  chassis.add(wavingArm);

  // Headlights (-Z front) + warm ground beam cone
  const headlightCones = [];
  [-0.52, 0.52].forEach((x) => {
    const hl = new THREE.Mesh(new THREE.SphereGeometry(0.14, 12, 12), mats.headlightGlow);
    hl.scale.set(1, 1, 0.5);
    hl.position.set(x, 0.68, -1.24);
    chassis.add(hl);

    const coneGeo = new THREE.ConeGeometry(0.55, 2.0, 14, 1, true);
    const cone = new THREE.Mesh(coneGeo, mats.headlightConeMat);
    cone.rotation.x = -Math.PI / 2;
    cone.position.set(x, 0.24, -2.25);
    chassis.add(cone);
    headlightCones.push(cone);

    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.12, 0.06), mats.taillightGlow);
    tl.position.set(x, 0.72, 1.24);
    chassis.add(tl);
  });

  // 4 Gold-rim wheels grounded at y = 0
  const wheels = [];
  [
    [-0.78, 0.34, -0.78],
    [0.78, 0.34, -0.78],
    [-0.78, 0.34, 0.78],
    [0.78, 0.34, 0.78]
  ].forEach(([x, y, z]) => {
    const w = buildWheelMesh(mats, 0.34, 0.22);
    w.position.set(x, y, z);
    root.add(w);
    wheels.push(w);
  });

  return { root, chassis, wheels, headGroup, wavingArm, headlightCones };
}

function buildBikeModel(mats) {
  const root = new THREE.Group();
  const leanGroup = new THREE.Group();
  root.add(leanGroup);

  // Maroon scooter deck + rear cowl + front leg shield (faces -Z)
  const deck = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.16, 1.12), mats.scooterMaroon);
  deck.position.set(0, 0.36, 0.05);
  leanGroup.add(deck);

  const rearBody = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.56, 8, 14), mats.scooterMaroon);
  rearBody.rotation.x = Math.PI / 2;
  rearBody.position.set(0, 0.56, 0.42);
  leanGroup.add(rearBody);

  const frontShield = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.78, 0.20), mats.scooterMaroon);
  frontShield.position.set(0, 0.72, -0.58);
  frontShield.rotation.x = 0.22;
  leanGroup.add(frontShield);

  const frontFork = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.045, 0.65, 10), mats.goldMetal);
  frontFork.position.set(0, 0.56, -0.76);
  frontFork.rotation.x = 0.26;
  leanGroup.add(frontFork);

  const handlebar = new THREE.Mesh(new THREE.CylinderGeometry(0.038, 0.038, 0.86, 10), mats.chromeTrim);
  handlebar.rotation.z = Math.PI / 2;
  handlebar.position.set(0, 1.15, -0.54);
  leanGroup.add(handlebar);

  const headlight = new THREE.Mesh(new THREE.SphereGeometry(0.13, 12, 12), mats.headlightGlow);
  headlight.scale.set(1, 1, 0.6);
  headlight.position.set(0, 0.96, -0.70);
  leanGroup.add(headlight);

  const cone = new THREE.Mesh(new THREE.ConeGeometry(0.55, 2.1, 14, 1, true), mats.headlightConeMat);
  cone.rotation.x = -Math.PI / 2;
  cone.position.set(0, 0.25, -1.75);
  leanGroup.add(cone);

  const seat = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.14, 0.58), mats.rubberTire);
  seat.position.set(0, 0.72, 0.22);
  leanGroup.add(seat);

  const { upper, headGroup } = buildRydoUpperBody(mats, { scale: 0.96 });
  upper.position.set(0, 0.64, 0.14);
  upper.rotation.x = -0.18;
  leanGroup.add(upper);

  [-0.28, 0.28].forEach((x) => {
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 0.38, 6, 10), mats.jacketMaroon);
    arm.position.set(x, 1.06, -0.18);
    arm.rotation.x = Math.PI / 2 - 0.2;
    leanGroup.add(arm);
  });

  const tail = new THREE.Mesh(new THREE.CapsuleGeometry(0.09, 0.68, 8, 12), mats.furBrown);
  tail.position.set(0, 0.84, 0.78);
  tail.rotation.x = 1.05;
  leanGroup.add(tail);

  const frontWheel = buildWheelMesh(mats, 0.34, 0.18);
  frontWheel.position.set(0, 0.34, -0.80);
  leanGroup.add(frontWheel);

  const rearWheel = buildWheelMesh(mats, 0.34, 0.20);
  rearWheel.position.set(0, 0.34, 0.72);
  leanGroup.add(rearWheel);

  return { root, leanGroup, wheels: [frontWheel, rearWheel], tail, headGroup, headlightCones: [cone] };
}

function buildWalkModel(mats) {
  const root = new THREE.Group();
  const bodyBounce = new THREE.Group();
  root.add(bodyBounce);

  const { upper, headGroup } = buildRydoUpperBody(mats, { scale: 1.08 });
  upper.position.set(0, 0.54, 0);
  bodyBounce.add(upper);

  const leftArmPivot = new THREE.Group();
  leftArmPivot.position.set(-0.38, 1.12, 0);
  const leftArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.34, 6, 10), mats.jacketMaroon);
  leftArm.position.set(0, -0.18, 0);
  leftArmPivot.add(leftArm);
  bodyBounce.add(leftArmPivot);

  const rightArmPivot = new THREE.Group();
  rightArmPivot.position.set(0.38, 1.12, 0);
  const rightArm = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.34, 6, 10), mats.jacketMaroon);
  rightArm.position.set(0, -0.18, 0);
  rightArmPivot.add(rightArm);
  bodyBounce.add(rightArmPivot);

  function makeLeg(xOffset) {
    const legPivot = new THREE.Group();
    legPivot.position.set(xOffset, 0.58, 0);
    const legMesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.095, 0.30, 6, 10), mats.furBrown);
    legMesh.position.set(0, -0.22, 0);
    legPivot.add(legMesh);

    const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.20, 0.14, 0.32), mats.jacketMaroon);
    shoe.position.set(0, -0.50, -0.06);
    legPivot.add(shoe);

    const sole = new THREE.Mesh(new THREE.BoxGeometry(0.21, 0.04, 0.33), mats.goldMetal);
    sole.position.set(0, -0.56, -0.06);
    legPivot.add(sole);
    return legPivot;
  }

  const leftLegPivot = makeLeg(-0.18);
  const rightLegPivot = makeLeg(0.18);
  bodyBounce.add(leftLegPivot);
  bodyBounce.add(rightLegPivot);

  const tailPivot = new THREE.Group();
  tailPivot.position.set(0, 0.66, 0.28);
  const tail = new THREE.Mesh(new THREE.CapsuleGeometry(0.09, 0.62, 8, 12), mats.furBrown);
  tail.position.set(0, 0.14, 0.26);
  tail.rotation.x = 1.0;
  tailPivot.add(tail);
  bodyBounce.add(tailPivot);

  return { root, bodyBounce, leftArmPivot, rightArmPivot, leftLegPivot, rightLegPivot, tailPivot, headGroup };
}

class Rydo3DController {
  constructor() {
    this.map = null;
    this.mode = 'car'; // 'car' | 'bike' | 'walk'
    this.isLastSeen = false;
    this.isDarkMode = true;
    this.isNavigating = false;
    this.isPowerSaver = false;
    this.isSoftwareGl = detectSoftwareWebGL();

    this.targetLngLat = null;
    this.currentLngLat = null;
    this.targetBearing = 0;
    this.currentBearing = 0;
    this.routeCoords = null;
    this.currentSpeedHint = 0;

    this._lastFrameMs = performance.now();
    this._phase = 0;
    this._repaintTimer = null;
    this._layerAttached = false;
    this._hasRenderedFrame = false;

    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.mats = null;
    this.avatarRoot = null;
    this.pointerRing = null;
    this.pointerHalo = null;
    this.pointerChevron = null;
    this.carModel = null;
    this.bikeModel = null;
    this.walkModel = null;
  }

  attachToMap(mapInstance) {
    if (!mapInstance) return;
    this.map = mapInstance;
    if (mapInstance.getLayer(LAYER_ID)) {
      this._layerAttached = true;
      return;
    }

    const customLayer = {
      id: LAYER_ID,
      type: 'custom',
      renderingMode: '3d',
      onAdd: (mapRef, gl) => {
        this._initThreeScene(mapRef, gl);
      },
      render: (gl, matrix) => {
        this._renderFrame(gl, matrix);
      },
      onRemove: () => {
        this._disposeScene();
      }
    };

    try {
      mapInstance.addLayer(customLayer);
      this._layerAttached = true;
      this._scheduleNextRepaint();
    } catch (e) {
      console.warn('[Rydo 3D Mascot] Failed to attach custom 3D layer:', e);
    }
  }

  _initThreeScene(mapRef, gl) {
    this.camera = new THREE.Camera();
    this.scene = new THREE.Scene();

    this.renderer = new THREE.WebGLRenderer({
      canvas: mapRef.getCanvas(),
      context: gl,
      antialias: !this.isSoftwareGl
    });
    this.renderer.autoClear = false;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;

    // Bright 3-Point + Ambient Lighting Rig (zero FBO/PMREM calls on MapLibre's shared context)
    const ambient = new THREE.AmbientLight(0xffffff, 0.65);
    this.scene.add(ambient);

    const keyLight = new THREE.DirectionalLight(0xfff7ed, 2.1);
    keyLight.position.set(18, 32, -16);
    this.scene.add(keyLight);

    const hemiLight = new THREE.HemisphereLight(0xf0f9ff, 0x334155, 1.15);
    this.scene.add(hemiLight);

    const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.85);
    rimLight.position.set(-16, 14, 22);
    this.scene.add(rimLight);

    this.mats = createMaterialsLibrary();

    this.avatarRoot = new THREE.Group();
    this.scene.add(this.avatarRoot);

    // Contact shadow + Google Maps-style directional pointer ring lifted slightly above z=0 to prevent depth-fighting
    const shadowPlane = new THREE.Mesh(new THREE.PlaneGeometry(3.3, 3.7), this.mats.shadowMat);
    shadowPlane.rotation.x = -Math.PI / 2;
    shadowPlane.position.y = 0.04;
    this.avatarRoot.add(shadowPlane);

    this.pointerHalo = new THREE.Mesh(new THREE.CircleGeometry(1.75, 32), this.mats.pointerHaloMat);
    this.pointerHalo.rotation.x = -Math.PI / 2;
    this.pointerHalo.position.y = 0.06;
    this.avatarRoot.add(this.pointerHalo);

    this.pointerRing = new THREE.Mesh(new THREE.RingGeometry(1.32, 1.56, 36), this.mats.pointerRingMat);
    this.pointerRing.rotation.x = -Math.PI / 2;
    this.pointerRing.position.y = 0.08;
    this.avatarRoot.add(this.pointerRing);

    // Forward direction chevron ahead of ring (faces -Z)
    const chevShape = new THREE.Shape();
    chevShape.moveTo(0, 0.58);
    chevShape.lineTo(-0.44, -0.15);
    chevShape.lineTo(0, 0.06);
    chevShape.lineTo(0.44, -0.15);
    chevShape.closePath();
    this.pointerChevron = new THREE.Mesh(new THREE.ShapeGeometry(chevShape), this.mats.pointerRingMat);
    this.pointerChevron.rotation.x = -Math.PI / 2;
    this.pointerChevron.position.set(0, 0.09, -1.94);
    this.avatarRoot.add(this.pointerChevron);

    // Build all 3 mode models once and toggle visibility cleanly
    this.carModel = buildCarModel(this.mats);
    this.bikeModel = buildBikeModel(this.mats);
    this.walkModel = buildWalkModel(this.mats);

    this.avatarRoot.add(this.carModel.root);
    this.avatarRoot.add(this.bikeModel.root);
    this.avatarRoot.add(this.walkModel.root);

    // Prevent MapLibre custom projection matrix from ever triggering false frustum culling
    this.avatarRoot.traverse((obj) => {
      if (obj.isMesh) obj.frustumCulled = false;
    });

    this._syncModeVisibility();
    this._syncStatusColors();
  }

  _syncModeVisibility() {
    if (!this.carModel || !this.bikeModel || !this.walkModel) return;
    this.carModel.root.visible = this.mode === 'car';
    this.bikeModel.root.visible = this.mode === 'bike';
    this.walkModel.root.visible = this.mode === 'walk';
  }

  _syncStatusColors() {
    if (!this.mats) return;
    const accentHex = this.isLastSeen ? 0xf59e0b : (this.mode === 'bike' ? 0xf59e0b : 0x06b6d4);
    this.mats.pointerRingMat.color.setHex(accentHex);
    this.mats.pointerHaloMat.color.setHex(accentHex);
    this.mats.headlightConeMat.opacity = this.isDarkMode ? 0.24 : 0.08;
    this.mats.headlightGlow.emissiveIntensity = this.isDarkMode ? 1.8 : 0.9;
  }

  setMode(mode) {
    if (mode === 'car' || mode === 'bike' || mode === 'walk') {
      this.mode = mode;
      this._syncModeVisibility();
      this._syncStatusColors();
      if (this.map) this.map.triggerRepaint();
    }
  }

  setTheme(isDark) {
    this.isDarkMode = !!isDark;
    this._syncStatusColors();
    if (this.map) this.map.triggerRepaint();
  }

  setNavigationState(isNav, powerSaver = false) {
    this.isNavigating = !!isNav;
    this.isPowerSaver = !!powerSaver;
    if (this.map) this.map.triggerRepaint();
  }

  setRoutePath(coords) {
    this.routeCoords = Array.isArray(coords) && coords.length >= 2 ? coords : null;
    if (this.routeCoords && this.currentLngLat) {
      const snapped = this._snapToRoute(this.currentLngLat[0], this.currentLngLat[1]);
      if (snapped) {
        this.targetBearing = snapped.bearing;
      }
    }
    if (this.map) this.map.triggerRepaint();
  }

  setPose(lngLat, bearingDeg = null, opts = {}) {
    if (!lngLat || !Array.isArray(lngLat) || lngLat.length < 2) return;
    const rawLng = Number(lngLat[0]);
    const rawLat = Number(lngLat[1]);
    if (isNaN(rawLng) || isNaN(rawLat)) return;

    if (typeof opts.isLastSeen === 'boolean') {
      this.isLastSeen = opts.isLastSeen;
      this._syncStatusColors();
    }

    let nextLng = rawLng;
    let nextLat = rawLat;
    let nextBearing = bearingDeg;

    if (this.routeCoords && this.routeCoords.length >= 2 && !this.isLastSeen) {
      const snapped = this._snapToRoute(rawLng, rawLat);
      if (snapped && snapped.distMeters <= 35) {
        nextLng = snapped.lng;
        nextLat = snapped.lat;
        if (nextBearing === null || this.isNavigating) {
          nextBearing = snapped.bearing;
        }
      }
    }

    if (!this.currentLngLat) {
      this.currentLngLat = [nextLng, nextLat];
      if (typeof nextBearing === 'number' && !isNaN(nextBearing)) {
        this.currentBearing = nextBearing;
        this.targetBearing = nextBearing;
      }
    } else {
      const movedM = haversineMeters(this.currentLngLat[0], this.currentLngLat[1], nextLng, nextLat);
      if (movedM > 0.35) {
        this.currentSpeedHint = Math.min(1.8, Math.max(0.6, movedM / 4));
        if ((nextBearing === null || isNaN(nextBearing)) && movedM > 2.0) {
          nextBearing = computeBearingDeg(this.currentLngLat[0], this.currentLngLat[1], nextLng, nextLat);
        }
      }
    }

    this.targetLngLat = [nextLng, nextLat];
    if (typeof nextBearing === 'number' && !isNaN(nextBearing)) {
      this.targetBearing = nextBearing;
    }

    if (this.map) this.map.triggerRepaint();
  }

  _snapToRoute(lng, lat) {
    const coords = this.routeCoords;
    if (!coords || coords.length < 2) return null;

    let bestDist = Infinity;
    let bestLng = lng;
    let bestLat = lat;
    let bestSegIdx = 0;

    for (let i = 0; i < coords.length - 1; i++) {
      const ax = coords[i][0], ay = coords[i][1];
      const bx = coords[i + 1][0], by = coords[i + 1][1];
      const dx = bx - ax, dy = by - ay;
      const lenSq = dx * dx + dy * dy;
      let t = lenSq > 0 ? ((lng - ax) * dx + (lat - ay) * dy) / lenSq : 0;
      t = Math.max(0, Math.min(1, t));
      const px = ax + t * dx;
      const py = ay + t * dy;
      const d = haversineMeters(lng, lat, px, py);
      if (d < bestDist) {
        bestDist = d;
        bestLng = px;
        bestLat = py;
        bestSegIdx = i;
      }
    }

    let aheadPt = coords[Math.min(bestSegIdx + 1, coords.length - 1)];
    for (let j = bestSegIdx + 1; j < coords.length; j++) {
      if (haversineMeters(bestLng, bestLat, coords[j][0], coords[j][1]) >= 14) {
        aheadPt = coords[j];
        break;
      }
    }
    const bearing = computeBearingDeg(bestLng, bestLat, aheadPt[0], aheadPt[1]);
    return { lng: bestLng, lat: bestLat, distMeters: bestDist, bearing };
  }

  _scheduleNextRepaint() {
    if (this._repaintTimer || !this.map) return;
    if (document.hidden) return;

    const tick = () => {
      this._repaintTimer = null;
      if (!this.map || !this._layerAttached || document.hidden) return;
      if (this.currentLngLat) {
        this.map.triggerRepaint();
      }
      const intervalMs = this.isSoftwareGl ? 90 : (this.isPowerSaver ? 60 : 0);
      if (intervalMs > 0) {
        this._repaintTimer = window.setTimeout(tick, intervalMs);
      } else {
        this._repaintTimer = window.requestAnimationFrame(tick);
      }
    };

    const intervalMs = this.isSoftwareGl ? 90 : (this.isPowerSaver ? 60 : 0);
    if (intervalMs > 0) {
      this._repaintTimer = window.setTimeout(tick, intervalMs);
    } else {
      this._repaintTimer = window.requestAnimationFrame(tick);
    }
  }

  _renderFrame(gl, matrix) {
    if (!this.renderer || !this.scene || !this.camera || !this.currentLngLat) return;

    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (now - this._lastFrameMs) / 1000));
    this._lastFrameMs = now;

    // Smooth exponential damping toward target coordinates & bearing along the path
    if (this.targetLngLat) {
      const distRemaining = haversineMeters(
        this.currentLngLat[0], this.currentLngLat[1],
        this.targetLngLat[0], this.targetLngLat[1]
      );
      if (distRemaining > 2500) {
        this.currentLngLat[0] = this.targetLngLat[0];
        this.currentLngLat[1] = this.targetLngLat[1];
      } else {
        const lambdaPos = this.isNavigating ? 7.5 : 5.5;
        this.currentLngLat[0] = THREE.MathUtils.damp(this.currentLngLat[0], this.targetLngLat[0], lambdaPos, dt);
        this.currentLngLat[1] = THREE.MathUtils.damp(this.currentLngLat[1], this.targetLngLat[1], lambdaPos, dt);
      }
    }

    const angleDelta = shortestAngleDiff(this.currentBearing, this.targetBearing);
    const prevBearing = this.currentBearing;
    this.currentBearing = (this.currentBearing + angleDelta * (1 - Math.exp(-8.5 * dt)) + 360) % 360;
    const turnRateDeg = shortestAngleDiff(prevBearing, this.currentBearing) / dt;

    this.currentSpeedHint = THREE.MathUtils.damp(this.currentSpeedHint, this.isNavigating ? 1.0 : 0.18, 3.0, dt);
    const animSpeed = this.isNavigating ? 1.4 : (0.55 + this.currentSpeedHint * 0.9);
    this._phase += dt * animSpeed;

    // Mode-specific 3D animations
    const bankRad = THREE.MathUtils.clamp(-turnRateDeg * 0.003, -0.28, 0.28);
    if (this.mode === 'car' && this.carModel) {
      this.carModel.wheels.forEach((w) => {
        w.rotation.x -= dt * (this.isNavigating ? 10 : 2.8);
      });
      this.carModel.chassis.position.y = Math.sin(this._phase * 6.5) * 0.025;
      this.carModel.chassis.rotation.z = THREE.MathUtils.damp(this.carModel.chassis.rotation.z, bankRad * 0.45, 7, dt);
      this.carModel.wavingArm.rotation.z = 0.65 + Math.sin(this._phase * 4.2) * 0.22;
      this.carModel.headGroup.rotation.y = Math.sin(this._phase * 1.8) * 0.12;
    } else if (this.mode === 'bike' && this.bikeModel) {
      this.bikeModel.wheels.forEach((w) => {
        w.rotation.x -= dt * (this.isNavigating ? 12 : 3.2);
      });
      this.bikeModel.leanGroup.rotation.z = THREE.MathUtils.damp(this.bikeModel.leanGroup.rotation.z, bankRad, 8, dt);
      this.bikeModel.leanGroup.position.y = Math.sin(this._phase * 7.0) * 0.02;
      this.bikeModel.tail.rotation.y = Math.sin(this._phase * 8.0) * 0.22;
      this.bikeModel.headGroup.rotation.y = Math.sin(this._phase * 2.0) * 0.1;
    } else if (this.mode === 'walk' && this.walkModel) {
      const strideRate = this.isNavigating ? 7.5 : 4.2;
      const swing = Math.sin(now * 0.001 * strideRate) * (this.isNavigating ? 0.58 : 0.34);
      this.walkModel.leftLegPivot.rotation.x = swing;
      this.walkModel.rightLegPivot.rotation.x = -swing;
      this.walkModel.leftArmPivot.rotation.x = -swing * 0.85;
      this.walkModel.rightArmPivot.rotation.x = swing * 0.85;
      this.walkModel.bodyBounce.position.y = Math.abs(Math.sin(now * 0.001 * strideRate)) * 0.08;
      this.walkModel.tailPivot.rotation.y = Math.sin(now * 0.001 * strideRate * 1.2) * 0.28;
      this.walkModel.headGroup.rotation.y = Math.sin(now * 0.0015) * 0.14;
    }

    if (this.pointerHalo) {
      const s = 1 + Math.sin(now * 0.0035) * 0.07;
      this.pointerHalo.scale.set(s, s, 1);
    }

    // Screen-constant pixel sizing: stays ~52-68px tall at every zoom level (Google Maps style)
    const merc = maplibregl.MercatorCoordinate.fromLngLat(this.currentLngLat, 0);
    const zoom = this.map ? this.map.getZoom() : 15;
    const mercUnitsPerPx = 1 / (512 * Math.pow(2, zoom));
    const pxPerModelUnit = this.isNavigating ? 25 : (zoom < 10 ? 18 : 22);
    const scale = mercUnitsPerPx * pxPerModelUnit;

    const mvpArray = (matrix && matrix.defaultProjectionData && matrix.defaultProjectionData.mainMatrix)
      ? matrix.defaultProjectionData.mainMatrix
      : matrix;
    if (!mvpArray) return;

    _mvpMat4.fromArray(mvpArray);
    _rotZMat4.makeRotationZ(-this.currentBearing * Math.PI / 180);
    _scaleVec3.set(scale, -scale, scale);

    _localMat4
      .makeTranslation(merc.x, merc.y, merc.z)
      .scale(_scaleVec3)
      .multiply(_rotZMat4)
      .multiply(_rotXMat4);

    this.camera.projectionMatrix.copy(_mvpMat4).multiply(_localMat4);

    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);

    // Hide fallback flat 2D arrow only once 3D Rydo has genuinely rendered on screen
    if (!this._hasRenderedFrame) {
      this._hasRenderedFrame = true;
      const domIcon = document.getElementById('nav-arrow-icon');
      if (domIcon) {
        domIcon.style.opacity = '0';
        domIcon.style.pointerEvents = 'none';
      }
    }
  }

  _disposeScene() {
    if (this._repaintTimer) {
      window.cancelAnimationFrame(this._repaintTimer);
      window.clearTimeout(this._repaintTimer);
      this._repaintTimer = null;
    }
    this._layerAttached = false;
    this._hasRenderedFrame = false;
    const domIcon = document.getElementById('nav-arrow-icon');
    if (domIcon) {
      domIcon.style.opacity = '1';
      domIcon.style.pointerEvents = 'auto';
    }
    if (this.scene) {
      this.scene.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
    }
    if (this.mats && this.mats.shadowTex) this.mats.shadowTex.dispose();
    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.mats = null;
    this.avatarRoot = null;
  }
}

const controller = new Rydo3DController();
window.Rydo3DMascot = controller;

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && controller._layerAttached) {
    controller._scheduleNextRepaint();
  }
});

// Notify Supermaps if the module finishes loading slightly after map 'load'
window.dispatchEvent(new CustomEvent('rydo3dmascot:ready', { detail: controller }));
