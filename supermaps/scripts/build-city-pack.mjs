#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { PMTiles, FileSource, FetchSource, Compression, TileType, zxyToTileId } from 'pmtiles';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKS_DIR = path.resolve(__dirname, '../packs');
const DEFAULT_SOURCE_PMTILES = 'https://rydealot-supermaps-api.rydealotmaps.workers.dev/api/v1/pmtiles/india.pmtiles';
const OVERPASS_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter'
];

const LAUNCH_CITIES = [
  {
    id: 'warangal',
    name: 'Warangal & Hanamkonda',
    state: 'Telangana',
    version: 1,
    bbox: [79.44, 17.90, 79.66, 18.07],
    center: [79.5509, 17.9961],
    maxZoom: 14
  },
  {
    id: 'hyderabad',
    name: 'Hyderabad Core',
    state: 'Telangana',
    version: 1,
    bbox: [78.36, 17.34, 78.56, 17.50],
    center: [78.4867, 17.3850],
    maxZoom: 14
  }
];

function lng2tile(lon, zoom) {
  return Math.floor(((lon + 180) / 360) * Math.pow(2, zoom));
}

function lat2tile(lat, zoom) {
  const rad = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, zoom));
}

function encodeVarint(val, out) {
  let n = val;
  while (n >= 128) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
}

function serializePMTilesDirectory(entries) {
  const out = [];
  encodeVarint(entries.length, out);
  let lastId = 0;
  for (const e of entries) {
    encodeVarint(e.tileId - lastId, out);
    lastId = e.tileId;
  }
  for (const e of entries) {
    encodeVarint(e.runLength, out);
  }
  for (const e of entries) {
    encodeVarint(e.length, out);
  }
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (i > 0 && e.offset === entries[i - 1].offset + entries[i - 1].length) {
      encodeVarint(0, out);
    } else {
      encodeVarint(e.offset + 1, out);
    }
  }
  return Buffer.from(out);
}

function writeUint64LE(buf, offset, val) {
  const lo = val >>> 0;
  const hi = Math.floor(val / 4294967296) >>> 0;
  buf.writeUInt32LE(lo, offset);
  buf.writeUInt32LE(hi, offset + 4);
}

function buildPMTilesV3Buffer(tiles, metadata, bbox, center, maxZoom) {
  tiles.sort((a, b) => a.tileId - b.tileId);

  let dataOffset = 0;
  const entries = [];
  const dataChunks = [];
  for (const t of tiles) {
    entries.push({
      tileId: t.tileId,
      runLength: 1,
      offset: dataOffset,
      length: t.gzBytes.length
    });
    dataChunks.push(t.gzBytes);
    dataOffset += t.gzBytes.length;
  }

  const rootDirGz = zlib.gzipSync(serializePMTilesDirectory(entries));
  const metaGz = zlib.gzipSync(Buffer.from(JSON.stringify(metadata)));

  const headerSize = 127;
  const rootDirectoryOffset = headerSize;
  const rootDirectoryLength = rootDirGz.length;
  const jsonMetadataOffset = rootDirectoryOffset + rootDirectoryLength;
  const jsonMetadataLength = metaGz.length;
  const tileDataOffset = jsonMetadataOffset + jsonMetadataLength;
  const tileDataLength = dataOffset;

  const header = Buffer.alloc(headerSize);
  header.write('PMTiles', 0, 'ascii');
  header.writeUInt8(3, 7); // specVersion 3
  writeUint64LE(header, 8, rootDirectoryOffset);
  writeUint64LE(header, 16, rootDirectoryLength);
  writeUint64LE(header, 24, jsonMetadataOffset);
  writeUint64LE(header, 32, jsonMetadataLength);
  writeUint64LE(header, 40, 0); // leafDirectoryOffset
  writeUint64LE(header, 48, 0); // leafDirectoryLength
  writeUint64LE(header, 56, tileDataOffset);
  writeUint64LE(header, 64, tileDataLength);
  writeUint64LE(header, 72, entries.length);
  writeUint64LE(header, 80, entries.length);
  writeUint64LE(header, 88, entries.length);
  header.writeUInt8(1, 96); // clustered
  header.writeUInt8(Compression.Gzip, 97); // internalCompression
  header.writeUInt8(Compression.Gzip, 98); // tileCompression
  header.writeUInt8(TileType.Mvt, 99); // tileType
  header.writeUInt8(0, 100); // minZoom
  header.writeUInt8(maxZoom, 101); // maxZoom
  header.writeInt32LE(Math.round(bbox[0] * 1e7), 102);
  header.writeInt32LE(Math.round(bbox[1] * 1e7), 106);
  header.writeInt32LE(Math.round(bbox[2] * 1e7), 110);
  header.writeInt32LE(Math.round(bbox[3] * 1e7), 114);
  header.writeUInt8(Math.min(12, maxZoom), 118); // centerZoom
  header.writeInt32LE(Math.round(center[0] * 1e7), 119);
  header.writeInt32LE(Math.round(center[1] * 1e7), 123);

  return Buffer.concat([header, rootDirGz, metaGz, ...dataChunks]);
}

async function queryOverpass(ql) {
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'RydealotSupermapsBuilder/1.0'
        },
        body: 'data=' + encodeURIComponent(ql),
        signal: AbortSignal.timeout(90000)
      });
      if (!res.ok) {
        console.warn(`Overpass ${endpoint} -> HTTP ${res.status}`);
        continue;
      }
      const txt = await res.text();
      if (!txt.trim().startsWith('{')) {
        console.warn(`Overpass ${endpoint} returned non-JSON`);
        continue;
      }
      const data = JSON.parse(txt);
      if (data && Array.isArray(data.elements) && data.elements.length > 0) {
        return data;
      }
    } catch (e) {
      console.warn(`Overpass ${endpoint} failed:`, e.message);
    }
  }
  return null;
}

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

function classifyWay(tags) {
  const hw = tags.highway || '';
  const speedMap = {
    motorway: 80, motorway_link: 55,
    trunk: 65, trunk_link: 45,
    primary: 50, primary_link: 38,
    secondary: 42, secondary_link: 32,
    tertiary: 35, tertiary_link: 28,
    unclassified: 28, residential: 24,
    living_street: 16, service: 18,
    track: 15, pedestrian: 5, footway: 5, cycleway: 15, path: 8, steps: 4
  };
  const speedKmh = speedMap[hw] || 22;

  let carAllowed = ['motorway','motorway_link','trunk','trunk_link','primary','primary_link','secondary','secondary_link','tertiary','tertiary_link','unclassified','residential','living_street','service'].includes(hw);
  let bikeAllowed = ['trunk','trunk_link','primary','primary_link','secondary','secondary_link','tertiary','tertiary_link','unclassified','residential','living_street','service','track','cycleway'].includes(hw);
  let walkAllowed = !['motorway','motorway_link'].includes(hw);

  if (tags.access === 'no' || tags.access === 'private') {
    carAllowed = false; bikeAllowed = false;
  }
  if (tags.motor_vehicle === 'no' || tags.motorcar === 'no') carAllowed = false;
  if (tags.motorcycle === 'no') bikeAllowed = false;
  if (tags.foot === 'no') walkAllowed = false;

  const onewayForward = tags.oneway === 'yes' || tags.oneway === '1' || tags.oneway === 'true' || tags.junction === 'roundabout';
  const onewayReverse = tags.oneway === '-1';

  return { carAllowed, bikeAllowed, walkAllowed, speedKmh, onewayForward, onewayReverse };
}

function encodeRouteBinary(city, osmData) {
  const nodeCoords = new Map(); // osmId -> { lng, lat }
  const ways = [];
  for (const el of (osmData?.elements || [])) {
    if (el.type === 'node') {
      nodeCoords.set(el.id, { lng: el.lon, lat: el.lat });
    } else if (el.type === 'way' && Array.isArray(el.nodes) && el.nodes.length >= 2 && el.tags?.highway) {
      ways.push(el);
    }
  }

  // Only keep nodes referenced by drivable/walkable ways
  const osmToIdx = new Map();
  const nodes = []; // [lng, lat]
  const adj = [];

  function getIdx(osmId) {
    let idx = osmToIdx.get(osmId);
    if (idx !== undefined) return idx;
    const c = nodeCoords.get(osmId);
    if (!c) return -1;
    idx = nodes.length;
    osmToIdx.set(osmId, idx);
    nodes.push([c.lng, c.lat]);
    adj.push([]);
    return idx;
  }

  const nameOffsets = new Map();
  const nameChunks = [Buffer.from([0])]; // offset 0 = ""
  let nameBytesTotal = 1;
  function getNameOffset(name) {
    const clean = String(name || '').trim();
    if (!clean) return 0;
    if (nameOffsets.has(clean)) return nameOffsets.get(clean);
    const off = nameBytesTotal;
    const b = Buffer.from(clean + '\0', 'utf8');
    nameOffsets.set(clean, off);
    nameChunks.push(b);
    nameBytesTotal += b.length;
    return off;
  }

  let totalEdges = 0;
  for (const w of ways) {
    const cls = classifyWay(w.tags);
    if (!cls.carAllowed && !cls.bikeAllowed && !cls.walkAllowed) continue;
    const nameOff = getNameOffset(w.tags.name || w.tags.ref || w.tags.highway);

    for (let i = 0; i < w.nodes.length - 1; i++) {
      const u = getIdx(w.nodes[i]);
      const v = getIdx(w.nodes[i + 1]);
      if (u < 0 || v < 0 || u === v) continue;
      const dist = Math.max(1, Math.min(65535, Math.round(haversineMeters(nodes[u][0], nodes[u][1], nodes[v][0], nodes[v][1]))));

      const fFwd = (cls.carAllowed && !cls.onewayReverse ? 1 : 0) |
                   (cls.bikeAllowed && !cls.onewayReverse ? 2 : 0) |
                   (cls.walkAllowed ? 4 : 0) |
                   ((cls.onewayForward || cls.onewayReverse) ? 8 : 0);
      if (fFwd & 7) {
        adj[u].push({ to: v, dist, flags: fFwd, speed: cls.speedKmh, nameOff });
        totalEdges++;
      }

      const fRev = (cls.carAllowed && !cls.onewayForward ? 1 : 0) |
                   (cls.bikeAllowed && !cls.onewayForward ? 2 : 0) |
                   (cls.walkAllowed ? 4 : 0) |
                   ((cls.onewayForward || cls.onewayReverse) ? 8 : 0);
      if (fRev & 7) {
        adj[v].push({ to: u, dist, flags: fRev, speed: cls.speedKmh, nameOff });
        totalEdges++;
      }
    }
  }

  const nodeCount = nodes.length;
  const headerSize = 36;
  const nodesSize = nodeCount * 8;
  const offsetsSize = (nodeCount + 1) * 4;
  const edgesSize = totalEdges * 12;
  const totalSize = headerSize + nodesSize + offsetsSize + edgesSize + nameBytesTotal;

  const buf = Buffer.allocUnsafe(totalSize);
  buf.write('SMRT', 0, 'ascii');
  buf.writeUInt16LE(1, 4); // version
  buf.writeUInt16LE(0, 6);
  buf.writeFloatLE(city.bbox[0], 8);
  buf.writeFloatLE(city.bbox[1], 12);
  buf.writeFloatLE(city.bbox[2], 16);
  buf.writeFloatLE(city.bbox[3], 20);
  buf.writeUInt32LE(nodeCount, 24);
  buf.writeUInt32LE(totalEdges, 28);
  buf.writeUInt32LE(nameBytesTotal, 32);

  let pos = headerSize;
  for (let i = 0; i < nodeCount; i++) {
    buf.writeFloatLE(nodes[i][0], pos);
    buf.writeFloatLE(nodes[i][1], pos + 4);
    pos += 8;
  }

  let runningOffset = 0;
  for (let i = 0; i < nodeCount; i++) {
    buf.writeUInt32LE(runningOffset, pos);
    pos += 4;
    runningOffset += adj[i].length;
  }
  buf.writeUInt32LE(runningOffset, pos);
  pos += 4;

  for (let i = 0; i < nodeCount; i++) {
    for (const e of adj[i]) {
      buf.writeUInt32LE(e.to, pos);
      buf.writeUInt16LE(e.dist, pos + 4);
      buf.writeUInt8(e.flags, pos + 6);
      buf.writeUInt8(e.speed, pos + 7);
      buf.writeUInt32LE(e.nameOff, pos + 8);
      pos += 12;
    }
  }

  Buffer.concat(nameChunks).copy(buf, pos);
  return { buf, nodeCount, totalEdges };
}

function buildPlacesPack(city, osmData) {
  const seen = new Set();
  const places = [];
  const grid = {};

  const nodesById = new Map();
  for (const el of (osmData?.elements || [])) {
    if (el.type === 'node') nodesById.set(el.id, [el.lon, el.lat]);
  }

  for (const el of (osmData?.elements || [])) {
    const tags = el.tags || {};
    const name = (tags.name || tags['name:en'] || '').trim();
    if (!name || name.length < 2) continue;

    let lat = el.lat;
    let lng = el.lon;
    if ((lat === undefined || lng === undefined) && el.center) {
      lat = el.center.lat;
      lng = el.center.lon;
    } else if ((lat === undefined || lng === undefined) && Array.isArray(el.nodes) && el.nodes.length > 0) {
      const mid = nodesById.get(el.nodes[Math.floor(el.nodes.length / 2)]);
      if (mid) { lng = mid[0]; lat = mid[1]; }
    }
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;

    const gridKey = `${lat.toFixed(3)},${lng.toFixed(3)}`;
    if (!grid[gridKey]) {
      const area = tags['addr:suburb'] || tags['addr:neighbourhood'] || tags['addr:city'] || city.name;
      grid[gridKey] = `${name}, ${area}`;
    }

    const dedup = `${name.toLowerCase()}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);

    const cat = tags.amenity || tags.shop || tags.railway || tags.place || tags.highway || 'place';
    const area = tags['addr:suburb'] || tags['addr:neighbourhood'] || tags['addr:city'] || city.name;
    places.push({
      n: name,
      a: area,
      t: cat,
      lat: Number(lat.toFixed(5)),
      lng: Number(lng.toFixed(5))
    });
  }

  return {
    version: city.version,
    cityId: city.id,
    cityName: city.name,
    bbox: city.bbox,
    places: places.slice(0, 8000),
    grid
  };
}

async function buildCityPack(city, sourceUrlOrPath) {
  console.log(`\n=== Building pack for ${city.name} (${city.id}) ===`);
  fs.mkdirSync(PACKS_DIR, { recursive: true });
  const [minLng, minLat, maxLng, maxLat] = city.bbox;

  const pmtilesName = `${city.id}-v${city.version}.pmtiles`;
  const pmtilesPath = path.join(PACKS_DIR, pmtilesName);
  const rebuildTiles = process.argv.includes('--rebuild-tiles');

  let collectedTilesCount = 0;
  let pmtilesSize = 0;

  if (!rebuildTiles && fs.existsSync(pmtilesPath) && fs.statSync(pmtilesPath).size > 10000) {
    const fd = fs.openSync(pmtilesPath, 'r');
    const testReader = new PMTiles({
      getKey: () => pmtilesName,
      getBytes: async (offset, length) => {
        const b = Buffer.allocUnsafe(length);
        const bytesRead = fs.readSync(fd, b, 0, length, offset);
        return { data: b.buffer.slice(b.byteOffset, b.byteOffset + bytesRead) };
      }
    });
    const hdr = await testReader.getHeader().catch(() => null);
    fs.closeSync(fd);
    if (hdr && hdr.numAddressedTiles > 0) {
      collectedTilesCount = hdr.numAddressedTiles;
      pmtilesSize = fs.statSync(pmtilesPath).size;
      console.log(`Reusing existing ${pmtilesName}: ${(pmtilesSize / 1024 / 1024).toFixed(2)} MB (${collectedTilesCount} tiles)`);
    }
  }

  if (collectedTilesCount === 0) {
    const isLocal = fs.existsSync(sourceUrlOrPath);
    const archive = isLocal
      ? new PMTiles(new FileSource(fs.openSync(sourceUrlOrPath, 'r')))
      : new PMTiles(new FetchSource(sourceUrlOrPath));

    const srcMeta = await archive.getMetadata().catch(() => ({}));
    const [minLng2, minLat2, maxLng2, maxLat2] = city.bbox;

    const tileCoords = [];
    for (let z = 0; z <= city.maxZoom; z++) {
      const xMin = Math.max(0, lng2tile(minLng2, z));
      const xMax = Math.min((1 << z) - 1, lng2tile(maxLng2, z));
      const yMin = Math.max(0, lat2tile(maxLat2, z));
      const yMax = Math.min((1 << z) - 1, lat2tile(minLat2, z));
      for (let x = xMin; x <= xMax; x++) {
        for (let y = yMin; y <= yMax; y++) {
          tileCoords.push({ z, x, y, tileId: zxyToTileId(z, x, y) });
        }
      }
    }
    console.log(`Extracting ${tileCoords.length} tiles (z0..z${city.maxZoom})...`);

    const collectedTiles = [];
    const batchSize = 24;
    for (let i = 0; i < tileCoords.length; i += batchSize) {
      const batch = tileCoords.slice(i, i + batchSize);
      const resList = await Promise.all(
        batch.map(async (tc) => {
          try {
            const tile = await archive.getZxy(tc.z, tc.x, tc.y);
            if (tile && tile.data && tile.data.byteLength > 0) {
              return {
                tileId: tc.tileId,
                gzBytes: zlib.gzipSync(Buffer.from(tile.data))
              };
            }
          } catch (e) {}
          return null;
        })
      );
      for (const item of resList) {
        if (item) collectedTiles.push(item);
      }
    }

    const pmtilesBuf = buildPMTilesV3Buffer(collectedTiles, {
      name: `Supermaps ${city.name}`,
      version: String(city.version),
      vector_layers: srcMeta.vector_layers || []
    }, city.bbox, city.center, city.maxZoom);

    if (pmtilesBuf.length >= 25 * 1024 * 1024) {
      throw new Error(`${city.id} PMTiles exceeded 25 MiB Cloudflare Pages limit (${pmtilesBuf.length} bytes)`);
    }

    fs.writeFileSync(pmtilesPath, pmtilesBuf);
    collectedTilesCount = collectedTiles.length;
    pmtilesSize = pmtilesBuf.length;
    console.log(`Wrote ${pmtilesName}: ${(pmtilesSize / 1024 / 1024).toFixed(2)} MB (${collectedTilesCount} tiles)`);

    const fd = fs.openSync(pmtilesPath, 'r');
    const testReader = new PMTiles({
      getKey: () => pmtilesName,
      getBytes: async (offset, length) => {
        const b = Buffer.allocUnsafe(length);
        const bytesRead = fs.readSync(fd, b, 0, length, offset);
        return { data: b.buffer.slice(b.byteOffset, b.byteOffset + bytesRead) };
      }
    });
    const hdr = await testReader.getHeader();
    fs.closeSync(fd);
    console.log(`Verified ${pmtilesName} header: v${hdr.specVersion}, maxZoom=${hdr.maxZoom}, tiles=${hdr.numAddressedTiles}`);
  }

  // Query Overpass for real roads + places inside city bbox
  const ovBbox = `${minLat},${minLng},${maxLat},${maxLng}`;
  const roadQl = `[out:json][timeout:60];(way["highway"](${ovBbox});>;);out body;`;
  console.log('Querying Overpass for road graph + named places...');
  const roadOsm = await queryOverpass(roadQl);

  const poiQl = `[out:json][timeout:45];(nwr["amenity"]["name"](${ovBbox});nwr["shop"]["name"](${ovBbox});nwr["place"]["name"](${ovBbox});nwr["railway"]["name"](${ovBbox});nwr["tourism"]["name"](${ovBbox}););out center 4000;`;
  const poiOsm = await queryOverpass(poiQl);

  const combinedOsm = {
    elements: [
      ...((roadOsm && roadOsm.elements) || []),
      ...((poiOsm && poiOsm.elements) || [])
    ]
  };

  const placesObj = buildPlacesPack(city, combinedOsm);
  const placesName = `${city.id}-places-v${city.version}.json.gz`;
  const placesGz = zlib.gzipSync(Buffer.from(JSON.stringify(placesObj)));
  fs.writeFileSync(path.join(PACKS_DIR, placesName), placesGz);
  console.log(`Wrote ${placesName}: ${(placesGz.length / 1024).toFixed(1)} KB (${placesObj.places.length} places)`);

  const routeInfo = encodeRouteBinary(city, roadOsm);
  const routeName = `${city.id}-route-v${city.version}.bin.gz`;
  const routeGz = zlib.gzipSync(routeInfo.buf);
  fs.writeFileSync(path.join(PACKS_DIR, routeName), routeGz);
  console.log(`Wrote ${routeName}: ${(routeGz.length / 1024).toFixed(1)} KB (${routeInfo.nodeCount} nodes, ${routeInfo.totalEdges} directed edges)`);

  return {
    id: city.id,
    name: city.name,
    state: city.state,
    version: city.version,
    bbox: city.bbox,
    center: city.center,
    maxZoom: city.maxZoom,
    files: {
      pmtiles: `packs/${pmtilesName}`,
      places: `packs/${placesName}`,
      route: `packs/${routeName}`
    },
    sizes: {
      pmtiles: pmtilesSize,
      places: placesGz.length,
      route: routeGz.length,
      total: pmtilesSize + placesGz.length + routeGz.length
    },
    stats: {
      tiles: collectedTilesCount,
      places: placesObj.places.length,
      nodes: routeInfo.nodeCount,
      edges: routeInfo.totalEdges
    }
  };
}

async function main() {
  const args = process.argv.slice(2);
  const srcIdx = args.indexOf('--source');
  const source = srcIdx !== -1 && args[srcIdx + 1] ? args[srcIdx + 1] : DEFAULT_SOURCE_PMTILES;
  const cityArgIdx = args.indexOf('--city');
  const filterCity = cityArgIdx !== -1 ? args[cityArgIdx + 1] : null;

  const targets = filterCity
    ? LAUNCH_CITIES.filter((c) => c.id === filterCity)
    : LAUNCH_CITIES;

  const manifestPath = path.join(PACKS_DIR, 'cities-manifest.json');
  const byId = new Map();
  if (filterCity && fs.existsSync(manifestPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      for (const c of (prev.cities || [])) byId.set(c.id, c);
    } catch (e) {}
  }

  for (const city of targets) {
    const entry = await buildCityPack(city, source);
    byId.set(entry.id, entry);
  }

  const orderedEntries = LAUNCH_CITIES.map((c) => byId.get(c.id)).filter(Boolean);
  const manifest = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    cities: orderedEntries
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log('\nUpdated supermaps/packs/cities-manifest.json successfully.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
