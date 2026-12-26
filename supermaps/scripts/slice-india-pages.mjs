#!/usr/bin/env node
/**
 * RYDEALOT SUPERMAPS — ZERO-HUGGINGFACE CLOUDFLARE PAGES SLICER
 *
 * Slices india.pmtiles (2.42 GB) + oversized route graphs (>24 MiB) into
 * <24 MiB files organized across 4 regional Cloudflare Pages static shards
 * (north, south, east, west) so 100% of India maps, search, and routing
 * can be served from Cloudflare Pages for $0/month with unlimited reads.
 *
 * Usage:
 *   node supermaps/scripts/slice-india-pages.mjs \
 *     --pmtiles ./india.pmtiles \
 *     --packs-dir ./supermaps/packs \
 *     --out-dir ./supermaps/dist-pages-shards \
 *     --shard-urls south=https://rydealot-tiles-south.pages.dev,north=https://rydealot-tiles-north.pages.dev,east=https://rydealot-tiles-east.pages.dev,west=https://rydealot-tiles-west.pages.dev
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { PMTiles, FileSource, FetchSource, Compression, TileType, zxyToTileId } from 'pmtiles';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_PAGES_FILE_BYTES = 24 * 1024 * 1024; // Safe cap under Cloudflare Pages 25 MiB limit
const CHUNK_SPLIT_BYTES = 20 * 1024 * 1024;    // 20 MiB per binary route part
const DEFAULT_HF_PMTILES = 'https://huggingface.co/datasets/RydealotMaps/rydealot-maps/resolve/main/india.pmtiles';

function parseArgs(argv) {
  const args = {
    pmtiles: DEFAULT_HF_PMTILES,
    packsDir: path.resolve(__dirname, '../packs'),
    outDir: path.resolve(__dirname, '../dist-pages-shards'),
    manifestPath: path.resolve(__dirname, '../packs/cities-manifest.json'),
    shardUrls: {
      south: 'https://rydealot-tiles-south.pages.dev',
      north: 'https://rydealot-tiles-north.pages.dev',
      east: 'https://rydealot-tiles-east.pages.dev',
      west: 'https://rydealot-tiles-west.pages.dev'
    },
    onlyTiles: false,
    onlyRoutes: false,
    limit: 0
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--pmtiles' && v) { args.pmtiles = v; i++; }
    else if (k === '--packs-dir' && v) { args.packsDir = path.resolve(v); i++; }
    else if (k === '--out-dir' && v) { args.outDir = path.resolve(v); i++; }
    else if (k === '--manifest' && v) { args.manifestPath = path.resolve(v); i++; }
    else if (k === '--only-tiles') { args.onlyTiles = true; }
    else if (k === '--only-routes') { args.onlyRoutes = true; }
    else if (k === '--limit' && v) { args.limit = parseInt(v, 10) || 0; i++; }
    else if (k === '--shard-urls' && v) {
      for (const pair of v.split(',')) {
        const [zone, url] = pair.split('=');
        if (zone && url) args.shardUrls[zone.trim()] = url.trim().replace(/\/+$/, '');
      }
      i++;
    }
  }
  return args;
}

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
  for (const e of entries) encodeVarint(e.runLength, out);
  for (const e of entries) encodeVarint(e.length, out);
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
  buf.writeUInt32LE(val >>> 0, offset);
  buf.writeUInt32LE(Math.floor(val / 4294967296) >>> 0, offset + 4);
}

function buildPMTilesV3Buffer(tiles, metadata, bbox, minZoom, maxZoom) {
  tiles.sort((a, b) => a.tileId - b.tileId);
  let dataOffset = 0;
  const entries = [];
  const dataChunks = [];
  for (const t of tiles) {
    entries.push({ tileId: t.tileId, runLength: 1, offset: dataOffset, length: t.gzBytes.length });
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
  const center = [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];

  const header = Buffer.alloc(headerSize);
  header.write('PMTiles', 0, 'ascii');
  header.writeUInt8(3, 7);
  writeUint64LE(header, 8, rootDirectoryOffset);
  writeUint64LE(header, 16, rootDirectoryLength);
  writeUint64LE(header, 24, jsonMetadataOffset);
  writeUint64LE(header, 32, jsonMetadataLength);
  writeUint64LE(header, 40, 0);
  writeUint64LE(header, 48, 0);
  writeUint64LE(header, 56, tileDataOffset);
  writeUint64LE(header, 64, dataOffset);
  writeUint64LE(header, 72, entries.length);
  writeUint64LE(header, 80, entries.length);
  writeUint64LE(header, 88, entries.length);
  header.writeUInt8(1, 96);
  header.writeUInt8(Compression.Gzip, 97);
  header.writeUInt8(Compression.Gzip, 98);
  header.writeUInt8(TileType.Mvt, 99);
  header.writeUInt8(minZoom, 100);
  header.writeUInt8(maxZoom, 101);
  header.writeInt32LE(Math.round(bbox[0] * 1e7), 102);
  header.writeInt32LE(Math.round(bbox[1] * 1e7), 106);
  header.writeInt32LE(Math.round(bbox[2] * 1e7), 110);
  header.writeInt32LE(Math.round(bbox[3] * 1e7), 114);
  header.writeUInt8(Math.min(12, maxZoom), 118);
  header.writeInt32LE(Math.round(center[0] * 1e7), 119);
  header.writeInt32LE(Math.round(center[1] * 1e7), 123);

  return Buffer.concat([header, rootDirGz, metaGz, ...dataChunks]);
}

function openNodePMTiles(sourcePathOrUrl) {
  if (/^https?:\/\//i.test(sourcePathOrUrl)) {
    return new PMTiles(new FetchSource(sourcePathOrUrl));
  }
  const stat = fs.statSync(sourcePathOrUrl);
  if (stat.size < 127) {
    throw new Error(`PMTiles file too small (${stat.size} bytes): ${sourcePathOrUrl}`);
  }
  const fd = fs.openSync(sourcePathOrUrl, 'r');
  const magicBuf = Buffer.alloc(8);
  fs.readSync(fd, magicBuf, 0, 8, 0);
  if (magicBuf.toString('ascii', 0, 7) !== 'PMTiles' || magicBuf[7] !== 3) {
    const preview = magicBuf.toString('utf8').replace(/[^\x20-\x7e]/g, '?');
    throw new Error(`Not a valid PMTiles v3 file (${stat.size} bytes, header="${preview}"): ${sourcePathOrUrl}`);
  }
  return new PMTiles({
    getKey: () => sourcePathOrUrl,
    getBytes: async (offset, length) => {
      const buf = Buffer.alloc(length);
      const bytesRead = fs.readSync(fd, buf, 0, length, offset);
      return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead) };
    }
  });
}

async function extractZoomRangeTiles(archive, bbox, minZ, maxZ) {
  const [minLng, minLat, maxLng, maxLat] = bbox;
  const tiles = [];
  for (let z = minZ; z <= maxZ; z++) {
    const x0 = Math.max(0, lng2tile(minLng, z));
    const x1 = Math.min(Math.pow(2, z) - 1, lng2tile(maxLng, z));
    const y0 = Math.max(0, lat2tile(maxLat, z));
    const y1 = Math.min(Math.pow(2, z) - 1, lat2tile(minLat, z));

    const coords = [];
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        coords.push([z, x, y]);
      }
    }

    const BATCH = 128;
    for (let i = 0; i < coords.length; i += BATCH) {
      const batch = coords.slice(i, i + BATCH);
      const results = await Promise.all(
        batch.map(async ([tz, tx, ty]) => {
          try {
            const res = await archive.getZxy(tz, tx, ty);
            if (res && res.data && res.data.byteLength > 0) {
              const raw = Buffer.from(res.data);
              const gzBytes = (raw[0] === 0x1f && raw[1] === 0x8b) ? raw : zlib.gzipSync(raw);
              return { tileId: zxyToTileId(tz, tx, ty), gzBytes };
            }
          } catch (_) {}
          return null;
        })
      );
      for (const r of results) {
        if (r) tiles.push(r);
      }
    }
  }
  return tiles;
}

function getZoneForCenter(lng, lat) {
  if (lat >= 23.5) {
    return lng >= 82.0 ? 'east' : 'north';
  }
  return lng >= 79.0 ? 'east' : (lat < 17.5 ? 'south' : 'west');
}

function ensureShardHeaders(outDir) {
  for (const zone of ['north', 'south', 'east', 'west']) {
    const dir = path.join(outDir, zone);
    fs.mkdirSync(dir, { recursive: true });
    const headersPath = path.join(dir, '_headers');
    const content = [
      '/packs/*',
      '  Access-Control-Allow-Origin: *',
      '  Access-Control-Allow-Methods: GET, HEAD, OPTIONS',
      '  Cache-Control: public, max-age=31536000, immutable',
      ''
    ].join('\n');
    fs.writeFileSync(headersPath, content, 'utf8');
  }
}

async function sliceBoxUnderCap(archive, meta, idBase, bbox, minZ, maxZ, depth = 0) {
  const tiles = await extractZoomRangeTiles(archive, bbox, minZ, maxZ);
  if (tiles.length === 0) return [];
  const buf = buildPMTilesV3Buffer(tiles, meta, bbox, minZ, maxZ);
  if (buf.length <= MAX_PAGES_FILE_BYTES || depth >= 2) {
    return [{ id: idBase, bbox, minZoom: minZ, maxZoom: maxZ, buffer: buf }];
  }
  const midLng = (bbox[0] + bbox[2]) / 2;
  const midLat = (bbox[1] + bbox[3]) / 2;
  const quads = [
    [`${idBase}_sw`, [bbox[0], bbox[1], midLng, midLat]],
    [`${idBase}_se`, [midLng, bbox[1], bbox[2], midLat]],
    [`${idBase}_nw`, [bbox[0], midLat, midLng, bbox[3]]],
    [`${idBase}_ne`, [midLng, midLat, bbox[2], bbox[3]]]
  ];
  const out = [];
  for (const [subId, subBbox] of quads) {
    const parts = await sliceBoxUnderCap(archive, meta, subId, subBbox, minZ, maxZ, depth + 1);
    out.push(...parts);
  }
  return out;
}

function splitBinaryFileIfOversized(srcFilePath, destDir, relSubDir, relFilename) {
  if (!fs.existsSync(srcFilePath)) return null;
  const buf = fs.readFileSync(srcFilePath);
  if (buf.length <= MAX_PAGES_FILE_BYTES) {
    const outPath = path.join(destDir, relSubDir, relFilename);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return {
      chunked: false,
      totalBytes: buf.length,
      files: [`${relSubDir}/${relFilename}`.replace(/^\/+/, '')]
    };
  }
  const partFiles = [];
  let idx = 0;
  for (let off = 0; off < buf.length; off += CHUNK_SPLIT_BYTES) {
    const slice = buf.subarray(off, Math.min(buf.length, off + CHUNK_SPLIT_BYTES));
    const partRel = `${relSubDir}/${relFilename}.part${idx}`.replace(/^\/+/, '');
    const outPath = path.join(destDir, partRel);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, slice);
    partFiles.push(partRel);
    idx++;
  }
  return { chunked: true, totalBytes: buf.length, files: partFiles };
}

async function main() {
  const args = parseArgs(process.argv);
  if (!fs.existsSync(args.manifestPath)) {
    throw new Error(`Manifest not found: ${args.manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(args.manifestPath, 'utf8'));
  ensureShardHeaders(args.outDir);

  if (!args.onlyRoutes) {
    console.log(`[Slice] Opening PMTiles source: ${args.pmtiles}`);
    const archive = openNodePMTiles(args.pmtiles);
    const hdr = await archive.getHeader();
    console.log(`[Slice] Source PMTiles header: ${hdr.numAddressedTiles} addressed tiles, zoom ${hdr.minZoom}..${hdr.maxZoom}`);
    const meta = (await archive.getMetadata().catch(() => ({}))) || {};
    const indiaBbox = [68.0, 6.0, 98.0, 36.0];

    // 1. All-India Overview PMTiles (z0..z7, trimmed to z0..z6 if >24 MiB)
    let ovZoom = 7;
    let ovTiles = await extractZoomRangeTiles(archive, indiaBbox, 0, ovZoom);
    let ovBuf = buildPMTilesV3Buffer(ovTiles, meta, indiaBbox, 0, ovZoom);
    if (ovBuf.length > MAX_PAGES_FILE_BYTES) {
      ovZoom = 6;
      ovTiles = await extractZoomRangeTiles(archive, indiaBbox, 0, ovZoom);
      ovBuf = buildPMTilesV3Buffer(ovTiles, meta, indiaBbox, 0, ovZoom);
    }
    const ovRel = 'packs/india-overview-v1.pmtiles';
    const ovOutPath = path.join(args.outDir, 'south', ovRel);
    fs.mkdirSync(path.dirname(ovOutPath), { recursive: true });
    fs.writeFileSync(ovOutPath, ovBuf);
    manifest.overview = {
      version: 1,
      bbox: indiaBbox,
      minZoom: 0,
      maxZoom: ovZoom,
      files: { pmtiles: ovRel },
      mirrors: { pmtiles: [`${args.shardUrls.south}/${ovRel}`, ovRel] },
      sizes: { pmtiles: ovBuf.length }
    };
    console.log(`[Slice] ✅ Overview z0..z${ovZoom}: ${(ovBuf.length / 1048576).toFixed(2)} MiB`);

    // 2. Grid Visual Tiles (z8..z14, auto-subdivided under 24 MiB per file)
    const gridCities = (manifest.cities || []).filter(c => c.id.startsWith('in_') && Array.isArray(c.bbox));
    const maxCount = args.limit > 0 ? Math.min(args.limit, gridCities.length) : gridCities.length;
    for (let i = 0; i < maxCount; i++) {
      const city = gridCities[i];
      const zone = getZoneForCenter(city.center[0], city.center[1]);
      const parts = await sliceBoxUnderCap(archive, meta, city.id, city.bbox, 8, city.maxZoom || 14);
      if (parts.length === 1) {
        const rel = `packs/grid/${parts[0].id}-v1.pmtiles`;
        const dest = path.join(args.outDir, zone, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, parts[0].buffer);
        city.files = city.files || {};
        city.files.pmtiles = rel;
        city.mirrors = city.mirrors || {};
        city.mirrors.pmtiles = [`${args.shardUrls[zone]}/${rel}`];
        city.sizes = city.sizes || {};
        city.sizes.pmtiles = parts[0].buffer.length;
        console.log(`[Slice] [${i + 1}/${maxCount}] ${city.id} -> ${zone} (${(parts[0].buffer.length / 1048576).toFixed(2)} MiB)`);
      } else if (parts.length > 1) {
        city.visualShards = [];
        let totalPm = 0;
        for (const p of parts) {
          const rel = `packs/grid/${p.id}-v1.pmtiles`;
          const dest = path.join(args.outDir, zone, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, p.buffer);
          city.visualShards.push({
            id: p.id,
            bbox: p.bbox,
            minZoom: p.minZoom,
            maxZoom: p.maxZoom,
            mirrors: [`${args.shardUrls[zone]}/${rel}`],
            size: p.buffer.length
          });
          totalPm += p.buffer.length;
        }
        city.sizes = city.sizes || {};
        city.sizes.pmtiles = totalPm;
        console.log(`[Slice] [${i + 1}/${maxCount}] ${city.id} split into ${parts.length} shards -> ${zone}`);
      }
    }
  }

  if (!args.onlyTiles) {
    // 3. Split Backbone (36.9 MiB) & Oversized Grid Route/Places (<24 MiB per file)
    const bbPath = path.join(args.packsDir, 'india-backbone-route-v1.bin.gz');
    const bbRes = splitBinaryFileIfOversized(bbPath, path.join(args.outDir, 'south'), 'packs', 'india-backbone-route-v1.bin.gz');
    if (bbRes && manifest.backbone) {
      manifest.backbone.parts = manifest.backbone.parts || {};
      manifest.backbone.parts.route = bbRes.files.map(rel => [
        `${args.shardUrls.south}/${rel}`,
        `https://huggingface.co/datasets/RydealotMaps/rydealot-maps/resolve/main/${rel}`
      ]);
      console.log(`[Slice] ✅ Backbone split into ${bbRes.files.length} parts`);
    }

    const townsPath = path.join(args.packsDir, 'india-towns-v1.json.gz');
    const townsRes = splitBinaryFileIfOversized(townsPath, path.join(args.outDir, 'south'), 'packs', 'india-towns-v1.json.gz');
    if (townsRes && manifest.townsIndex) {
      manifest.townsIndex.mirrors = manifest.townsIndex.mirrors || {};
      manifest.townsIndex.mirrors.places = [
        `${args.shardUrls.south}/packs/india-towns-v1.json.gz`,
        ...(manifest.townsIndex.mirrors.places || [])
      ];
    }

    for (const city of manifest.cities || []) {
      if (!city.id.startsWith('in_')) continue;
      const zone = getZoneForCenter(city.center[0], city.center[1]);
      const shardDir = path.join(args.outDir, zone);

      const plFile = path.join(args.packsDir, 'grid', `${city.id}-places-v1.json.gz`);
      const plRes = splitBinaryFileIfOversized(plFile, shardDir, 'packs/grid', `${city.id}-places-v1.json.gz`);
      if (plRes && !plRes.chunked) {
        city.mirrors.places = [`${args.shardUrls[zone]}/${plRes.files[0]}`, ...(city.mirrors.places || [])];
      }

      const rtFile = path.join(args.packsDir, 'grid', `${city.id}-route-v1.bin.gz`);
      const rtRes = splitBinaryFileIfOversized(rtFile, shardDir, 'packs/grid', `${city.id}-route-v1.bin.gz`);
      if (rtRes) {
        if (rtRes.chunked) {
          city.parts = city.parts || {};
          city.parts.route = rtRes.files.map(rel => [`${args.shardUrls[zone]}/${rel}`]);
        } else {
          city.mirrors.route = [`${args.shardUrls[zone]}/${rtRes.files[0]}`, ...(city.mirrors.route || [])];
        }
      }
    }
  }

  manifest.updatedAt = new Date().toISOString();
  fs.writeFileSync(args.manifestPath, JSON.stringify(manifest), 'utf8');
  console.log(`\n[Slice] Updated manifest: ${args.manifestPath}`);
  console.log('[Slice] Deploy each shard folder to Cloudflare Pages (no card, $0, unlimited reads):');
  for (const zone of ['south', 'north', 'east', 'west']) {
    console.log(`  npx wrangler pages deploy "${path.join(args.outDir, zone)}" --project-name=rydealot-tiles-${zone}`);
  }
}

main().catch(err => {
  console.error('[Slice] Fatal:', err);
  process.exit(1);
});
