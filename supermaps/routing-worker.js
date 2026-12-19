// =========================================================================
// RYDEALOT SUPERMAPS — OFF-THREAD BIDIRECTIONAL A* ROUTING WORKER
// Runs strictly in a Web Worker (never blocks 60 FPS UI / map thread).
// Supports separate Bike vs Car vs Walk access/speed profiles on SMRT v1.
// =========================================================================
'use strict';

const graphs = new Map(); // cityId -> parsed typed-array CSR graph

function haversineMeters(lng1, lat1, lng2, lat2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function calculateBearingDeg(lat1, lng1, lat2, lng2) {
  const y = Math.sin(((lng2 - lng1) * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180);
  const x =
    Math.cos((lat1 * Math.PI) / 180) * Math.sin((lat2 * Math.PI) / 180) -
    Math.sin((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.cos(((lng2 - lng1) * Math.PI) / 180);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

class MinHeap {
  constructor() {
    this.nodes = [];
    this.priorities = [];
  }
  get size() {
    return this.nodes.length;
  }
  push(node, priority) {
    this.nodes.push(node);
    this.priorities.push(priority);
    let i = this.nodes.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.priorities[p] <= this.priorities[i]) break;
      this._swap(i, p);
      i = p;
    }
  }
  pop() {
    const n = this.nodes[0];
    const lastN = this.nodes.pop();
    const lastP = this.priorities.pop();
    if (this.nodes.length > 0) {
      this.nodes[0] = lastN;
      this.priorities[0] = lastP;
      let i = 0;
      const len = this.nodes.length;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < len && this.priorities[l] < this.priorities[smallest]) smallest = l;
        if (r < len && this.priorities[r] < this.priorities[smallest]) smallest = r;
        if (smallest === i) break;
        this._swap(i, smallest);
        i = smallest;
      }
    }
    return n;
  }
  _swap(i, j) {
    const tn = this.nodes[i];
    this.nodes[i] = this.nodes[j];
    this.nodes[j] = tn;
    const tp = this.priorities[i];
    this.priorities[i] = this.priorities[j];
    this.priorities[j] = tp;
  }
}

async function parseSmrtBuffer(rawBuf) {
  let buf = rawBuf;
  const u8 = new Uint8Array(buf);
  if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b && 'DecompressionStream' in self) {
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
    buf = await new Response(stream).arrayBuffer();
  }

  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'SMRT') throw new Error('Invalid SMRT routing graph header');

  const bbox = [
    dv.getFloat32(8, true),
    dv.getFloat32(12, true),
    dv.getFloat32(16, true),
    dv.getFloat32(20, true)
  ];
  const nodeCount = dv.getUint32(24, true);
  const edgeCount = dv.getUint32(28, true);
  const nameTableBytes = dv.getUint32(32, true);

  let pos = 36;
  const nodeLng = new Float32Array(nodeCount);
  const nodeLat = new Float32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    nodeLng[i] = dv.getFloat32(pos, true);
    nodeLat[i] = dv.getFloat32(pos + 4, true);
    pos += 8;
  }

  const offsets = new Uint32Array(nodeCount + 1);
  for (let i = 0; i <= nodeCount; i++) {
    offsets[i] = dv.getUint32(pos, true);
    pos += 4;
  }

  const edgeFrom = new Uint32Array(edgeCount);
  const edgeTo = new Uint32Array(edgeCount);
  const edgeDist = new Uint16Array(edgeCount);
  const edgeFlags = new Uint8Array(edgeCount);
  const edgeSpeed = new Uint8Array(edgeCount);
  const edgeNameOff = new Uint32Array(edgeCount);

  for (let u = 0; u < nodeCount; u++) {
    const startE = offsets[u];
    const endE = offsets[u + 1];
    for (let e = startE; e < endE; e++) {
      edgeFrom[e] = u;
      edgeTo[e] = dv.getUint32(pos, true);
      edgeDist[e] = dv.getUint16(pos + 4, true);
      edgeFlags[e] = dv.getUint8(pos + 6);
      edgeSpeed[e] = dv.getUint8(pos + 7);
      edgeNameOff[e] = dv.getUint32(pos + 8, true);
      pos += 12;
    }
  }

  const nameBytes = new Uint8Array(buf, pos, nameTableBytes);
  const textDecoder = new TextDecoder('utf-8');

  // Prebuild compact reverse CSR index for Bidirectional A*
  const revCounts = new Uint32Array(nodeCount);
  for (let e = 0; e < edgeCount; e++) {
    revCounts[edgeTo[e]]++;
  }
  const revOffsets = new Uint32Array(nodeCount + 1);
  for (let i = 0; i < nodeCount; i++) {
    revOffsets[i + 1] = revOffsets[i] + revCounts[i];
  }
  const revCursor = revOffsets.slice();
  const revEdgeIds = new Uint32Array(edgeCount);
  for (let e = 0; e < edgeCount; e++) {
    const v = edgeTo[e];
    revEdgeIds[revCursor[v]++] = e;
  }

  function readName(off) {
    if (!off || off >= nameBytes.length) return '';
    let end = off;
    while (end < nameBytes.length && nameBytes[end] !== 0) end++;
    return textDecoder.decode(nameBytes.subarray(off, end));
  }

  return {
    bbox,
    nodeCount,
    edgeCount,
    nodeLng,
    nodeLat,
    offsets,
    edgeFrom,
    edgeTo,
    edgeDist,
    edgeFlags,
    edgeSpeed,
    edgeNameOff,
    revOffsets,
    revEdgeIds,
    readName
  };
}

function findNearestNode(g, lng, lat, profileMask, minSpeed = 0) {
  let bestNode = -1;
  let bestDistSq = Infinity;
  const maxDegWindow = 0.015; // ~1.6 km

  for (let i = 0; i < g.nodeCount; i++) {
    const dx = g.nodeLng[i] - lng;
    if (dx > maxDegWindow || dx < -maxDegWindow) continue;
    const dy = g.nodeLat[i] - lat;
    if (dy > maxDegWindow || dy < -maxDegWindow) continue;

    // Must have at least 1 outgoing edge valid for profile (and optional speed filter)
    const s = g.offsets[i];
    const e = g.offsets[i + 1];
    let hasValid = false;
    for (let idx = s; idx < e; idx++) {
      if ((g.edgeFlags[idx] & profileMask) && g.edgeSpeed[idx] >= minSpeed) {
        hasValid = true;
        break;
      }
    }
    if (!hasValid) continue;

    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestNode = i;
    }
  }

  if (bestNode === -1) return { node: -1, distMeters: Infinity };
  const distMeters = haversineMeters(lng, lat, g.nodeLng[bestNode], g.nodeLat[bestNode]);
  return { node: bestNode, distMeters };
}

function runBidirectionalAStar(g, startNode, endNode, profile, penalizedEdges) {
  const n = g.nodeCount;
  const mask = profile === 'walk' ? 4 : profile === 'bike' ? 2 : 1;
  const maxSpeedMs = profile === 'walk' ? 1.4 : profile === 'bike' ? 12.5 : 22.2;

  const endLng = g.nodeLng[endNode];
  const endLat = g.nodeLat[endNode];
  const startLng = g.nodeLng[startNode];
  const startLat = g.nodeLat[startNode];

  const distF = new Float64Array(n).fill(Infinity);
  const distB = new Float64Array(n).fill(Infinity);
  const prevFNode = new Int32Array(n).fill(-1);
  const prevFEdge = new Int32Array(n).fill(-1);
  const nextBNode = new Int32Array(n).fill(-1);
  const nextBEdge = new Int32Array(n).fill(-1);
  const closedF = new Uint8Array(n);
  const closedB = new Uint8Array(n);

  const pqF = new MinHeap();
  const pqB = new MinHeap();

  distF[startNode] = 0;
  distB[endNode] = 0;
  pqF.push(startNode, haversineMeters(startLng, startLat, endLng, endLat) / maxSpeedMs);
  pqB.push(endNode, haversineMeters(endLng, endLat, startLng, startLat) / maxSpeedMs);

  let bestMu = Infinity;
  let meetNode = -1;
  let expansions = 0;
  const MAX_EXPANSIONS = 140000;

  function edgeCostSeconds(eIdx) {
    const dist = g.edgeDist[eIdx];
    let speedKmh = g.edgeSpeed[eIdx] || 22;
    if (profile === 'walk') {
      speedKmh = 4.8;
    } else if (profile === 'bike') {
      speedKmh = Math.min(45, Math.max(16, speedKmh * 0.9));
    }
    let sec = dist / (speedKmh / 3.6);
    if (penalizedEdges && penalizedEdges.has(eIdx)) {
      sec *= 1.85;
    }
    return sec;
  }

  while (pqF.size > 0 && pqB.size > 0 && expansions < MAX_EXPANSIONS) {
    // Expand smaller frontier
    if (pqF.size <= pqB.size) {
      const u = pqF.pop();
      if (closedF[u]) continue;
      closedF[u] = 1;
      expansions++;

      if (distF[u] >= bestMu) continue;

      const s = g.offsets[u];
      const eEnd = g.offsets[u + 1];
      for (let eIdx = s; eIdx < eEnd; eIdx++) {
        if (!(g.edgeFlags[eIdx] & mask)) continue;
        const v = g.edgeTo[eIdx];
        const alt = distF[u] + edgeCostSeconds(eIdx);
        if (alt < distF[v]) {
          distF[v] = alt;
          prevFNode[v] = u;
          prevFEdge[v] = eIdx;
          const h = haversineMeters(g.nodeLng[v], g.nodeLat[v], endLng, endLat) / maxSpeedMs;
          pqF.push(v, alt + h * 1.05);
          if (closedB[v] || distB[v] < Infinity) {
            const total = alt + distB[v];
            if (total < bestMu) {
              bestMu = total;
              meetNode = v;
            }
          }
        }
      }
    } else {
      const v = pqB.pop();
      if (closedB[v]) continue;
      closedB[v] = 1;
      expansions++;

      if (distB[v] >= bestMu) continue;

      const s = g.revOffsets[v];
      const eEnd = g.revOffsets[v + 1];
      for (let rIdx = s; rIdx < eEnd; rIdx++) {
        const eIdx = g.revEdgeIds[rIdx];
        if (!(g.edgeFlags[eIdx] & mask)) continue;
        const u = g.edgeFrom[eIdx];
        const alt = distB[v] + edgeCostSeconds(eIdx);
        if (alt < distB[u]) {
          distB[u] = alt;
          nextBNode[u] = v;
          nextBEdge[u] = eIdx;
          const h = haversineMeters(g.nodeLng[u], g.nodeLat[u], startLng, startLat) / maxSpeedMs;
          pqB.push(u, alt + h * 1.05);
          if (closedF[u] || distF[u] < Infinity) {
            const total = distF[u] + alt;
            if (total < bestMu) {
              bestMu = total;
              meetNode = u;
            }
          }
        }
      }
    }

    if (meetNode !== -1 && pqF.priorities[0] >= bestMu && pqB.priorities[0] >= bestMu) {
      break;
    }
  }

  if (meetNode === -1) return null;

  // Reconstruct node + edge sequence
  const fwdNodes = [];
  const fwdEdges = [];
  let cur = meetNode;
  while (cur !== startNode && cur !== -1) {
    fwdNodes.push(cur);
    const eIdx = prevFEdge[cur];
    if (eIdx !== -1) fwdEdges.push(eIdx);
    cur = prevFNode[cur];
  }
  fwdNodes.push(startNode);
  fwdNodes.reverse();
  fwdEdges.reverse();

  cur = meetNode;
  while (cur !== endNode && cur !== -1) {
    const eIdx = nextBEdge[cur];
    const nxt = nextBNode[cur];
    if (eIdx !== -1) fwdEdges.push(eIdx);
    if (nxt !== -1) fwdNodes.push(nxt);
    cur = nxt;
  }

  // Compute coordinates, total distance/duration & turn-by-turn steps
  const coordinates = [];
  let totalDist = 0;
  let totalDur = 0;
  const steps = [];
  let curRoadName = '';
  let segDist = 0;
  let segDur = 0;
  let prevBearing = null;

  for (let i = 0; i < fwdNodes.length; i++) {
    const idx = fwdNodes[i];
    coordinates.push([Number(g.nodeLng[idx].toFixed(6)), Number(g.nodeLat[idx].toFixed(6))]);
  }

  const roadNamesCount = new Map();

  for (let i = 0; i < fwdEdges.length; i++) {
    const eIdx = fwdEdges[i];
    const d = g.edgeDist[eIdx];
    const sp = profile === 'walk' ? 4.8 : profile === 'bike' ? Math.min(45, g.edgeSpeed[eIdx] || 24) : (g.edgeSpeed[eIdx] || 28);
    const dur = d / (sp / 3.6);
    totalDist += d;
    totalDur += dur;

    const u = g.edgeFrom[eIdx];
    const v = g.edgeTo[eIdx];
    const rName = g.readName(g.edgeNameOff[eIdx]) || 'Local Road';
    if (rName !== 'Local Road') {
      roadNamesCount.set(rName, (roadNamesCount.get(rName) || 0) + d);
    }
    const brg = calculateBearingDeg(g.nodeLat[u], g.nodeLng[u], g.nodeLat[v], g.nodeLng[v]);

    if (i === 0) {
      curRoadName = rName;
      steps.push({
        name: rName,
        distance: 0,
        duration: 0,
        maneuver: { type: 'depart', location: [g.nodeLng[u], g.nodeLat[u]] }
      });
    } else if (rName !== curRoadName && prevBearing !== null && segDist > 25) {
      let diff = ((brg - prevBearing + 540) % 360) - 180;
      let modifier = 'straight';
      if (diff > 35 && diff <= 125) modifier = 'right';
      else if (diff > 125) modifier = 'sharp right';
      else if (diff > 15) modifier = 'slight right';
      else if (diff < -35 && diff >= -125) modifier = 'left';
      else if (diff < -125) modifier = 'sharp left';
      else if (diff < -15) modifier = 'slight left';

      if (steps.length > 0) {
        steps[steps.length - 1].distance = Math.round(segDist);
        steps[steps.length - 1].duration = Math.round(segDur);
      }
      if (modifier !== 'straight') {
        steps.push({
          name: rName,
          distance: 0,
          duration: 0,
          maneuver: { type: 'turn', modifier, location: [g.nodeLng[u], g.nodeLat[u]] }
        });
      }
      curRoadName = rName;
      segDist = 0;
      segDur = 0;
    }

    segDist += d;
    segDur += dur;
    prevBearing = brg;
  }

  if (steps.length > 0) {
    steps[steps.length - 1].distance = Math.round(segDist);
    steps[steps.length - 1].duration = Math.round(segDur);
  }
  const endIdx = fwdNodes[fwdNodes.length - 1];
  steps.push({
    name: '',
    distance: 0,
    duration: 0,
    maneuver: { type: 'arrive', location: [g.nodeLng[endIdx], g.nodeLat[endIdx]] }
  });

  // Pick top road name by distance as route summary
  let topSummary = 'City Road';
  let bestD = -1;
  for (const [rn, rd] of roadNamesCount.entries()) {
    if (rd > bestD) {
      bestD = rd;
      topSummary = rn;
    }
  }

  return {
    distance: Math.round(totalDist),
    duration: Math.round(totalDur),
    summary: topSummary,
    geometry: {
      type: 'LineString',
      coordinates
    },
    legs: [
      {
        distance: Math.round(totalDist),
        duration: Math.round(totalDur),
        summary: topSummary,
        steps
      }
    ],
    _usedEdges: fwdEdges
  };
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'LOAD_GRAPH') {
    try {
      const parsed = await parseSmrtBuffer(msg.buffer);
      graphs.set(msg.cityId, parsed);
      self.postMessage({ type: 'GRAPH_LOADED', cityId: msg.cityId, nodes: parsed.nodeCount, edges: parsed.edgeCount });
    } catch (err) {
      self.postMessage({ type: 'GRAPH_ERROR', cityId: msg.cityId, error: err.message });
    }
    return;
  }

  if (msg.type === 'ROUTE') {
    const { id, cityId, start, dest, profile } = msg;
    const g = graphs.get(cityId);
    if (!g || g.nodeCount === 0) {
      self.postMessage({ id, fallbackRequired: true, reason: 'graph_not_ready' });
      return;
    }

    if (
      !Array.isArray(start) || !Array.isArray(dest) ||
      !Number.isFinite(start[0]) || !Number.isFinite(start[1]) ||
      !Number.isFinite(dest[0]) || !Number.isFinite(dest[1])
    ) {
      self.postMessage({ id, fallbackRequired: true, reason: 'invalid_coords' });
      return;
    }

    if (haversineMeters(start[0], start[1], dest[0], dest[1]) < 15) {
      self.postMessage({
        id,
        fallbackRequired: false,
        result: {
          code: 'Ok',
          source: 'on-device-worker',
          routes: [{
            distance: 0,
            duration: 0,
            geometry: { type: 'LineString', coordinates: [[start[0], start[1]], [dest[0], dest[1]]] },
            legs: [{ summary: 'Same location', distance: 0, duration: 0, steps: [] }]
          }]
        }
      });
      return;
    }

    const mask = profile === 'walk' ? 4 : profile === 'bike' ? 2 : 1;
    let sSnap = findNearestNode(g, start[0], start[1], mask, 0);
    let dSnap = findNearestNode(g, dest[0], dest[1], mask, 0);

    if (sSnap.node === -1 || dSnap.node === -1 || sSnap.distMeters > 750 || dSnap.distMeters > 750) {
      self.postMessage({ id, fallbackRequired: true, reason: 'off_road_or_outside_pack' });
      return;
    }

    if (sSnap.node === dSnap.node) {
      self.postMessage({
        id,
        fallbackRequired: false,
        result: {
          code: 'Ok',
          source: 'on-device-worker',
          routes: [{
            distance: 0,
            duration: 0,
            geometry: { type: 'LineString', coordinates: [[g.nodeLng[sSnap.node], g.nodeLat[sSnap.node]]] },
            legs: [{ summary: 'Already at destination', distance: 0, duration: 0, steps: [] }]
          }]
        }
      });
      return;
    }

    let r1 = runBidirectionalAStar(g, sSnap.node, dSnap.node, profile, null);
    if (!r1 && profile !== 'walk') {
      // Retry snapping to public street network (skipping isolated parking/service driveways)
      const sPub = findNearestNode(g, start[0], start[1], mask, 22);
      const dPub = findNearestNode(g, dest[0], dest[1], mask, 22);
      if (sPub.node !== -1 && dPub.node !== -1 && sPub.distMeters <= 750 && dPub.distMeters <= 750) {
        sSnap = sPub;
        dSnap = dPub;
        r1 = runBidirectionalAStar(g, sSnap.node, dSnap.node, profile, null);
      }
    }
    if (!r1) {
      self.postMessage({ id, fallbackRequired: true, reason: 'no_local_path' });
      return;
    }

    const routes = [r1];
    // Generate 1 distinct alternative route if route is > 600m
    if (r1.distance > 600 && r1._usedEdges.length > 6) {
      const penSet = new Set();
      const midStart = Math.floor(r1._usedEdges.length * 0.15);
      const midEnd = Math.floor(r1._usedEdges.length * 0.85);
      for (let i = midStart; i < midEnd; i++) penSet.add(r1._usedEdges[i]);
      const r2 = runBidirectionalAStar(g, sSnap.node, dSnap.node, profile, penSet);
      if (r2 && r2.distance <= r1.distance * 1.45 && Math.abs(r2.distance - r1.distance) > 80) {
        routes.push(r2);
      }
    }

    const cleanRoutes = routes.map(({ _usedEdges, ...rest }) => rest);
    self.postMessage({
      id,
      fallbackRequired: false,
      result: {
        code: 'Ok',
        source: 'on-device-worker',
        routes: cleanRoutes
      }
    });
  }
};
