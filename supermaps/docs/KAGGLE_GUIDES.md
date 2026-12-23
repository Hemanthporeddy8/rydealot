# Supermaps Future Kaggle Build Guides

Copy any section below into a **Kaggle Notebook** (Internet: **ON**, CPU is enough).
Never hardcode tokens — add `HF_TOKEN` (and optional R2 keys) under **Add-ons → Secrets** and toggle them **ON** for the notebook.

---

## 1. Monthly / Quarterly India Map Refresh (`v2`, `v3`, ...)

Run this whenever you want fresh highways, flyovers, renamed roads, and POIs across India.
Bump `PACK_VERSION = 2` (then `3`, etc.) so phones automatically replace old packs cleanly.

### Cell 1 — Install tools & download fresh India `.osm.pbf`
```python
!apt-get -qq update
!apt-get -qq install -y osmium-tool curl
!pip -q install osmium huggingface_hub
!mkdir -p /kaggle/working/raw /kaggle/working/tmp /kaggle/working/packs/grid
!curl -L --progress-bar -o /kaggle/working/raw/india-latest.osm.pbf \
  "https://download.geofabrik.de/asia/india-latest.osm.pbf"
!ls -lh /kaggle/working/raw/india-latest.osm.pbf
```

### Cell 2 — Build refreshed versioned packs & auto-upload to Hugging Face
```python
import gc, gzip, json, math, os, shutil, struct, subprocess
from datetime import datetime, timezone
import osmium

PACK_VERSION = 2  # Change to 3, 4, ... on future refreshes
RAW_PBF = "/kaggle/working/raw/india-latest.osm.pbf"
TMP_DIR = "/kaggle/working/tmp"
PACKS_DIR = "/kaggle/working/packs"
GRID_DIR = f"{PACKS_DIR}/grid"
HF_REPO_ID = "RydealotMaps/rydealot-maps"
HF_BASE = f"https://huggingface.co/datasets/{HF_REPO_ID}/resolve/main/packs"
GRID_STEP = 2
BATCH = 15
MAX_PLACES_PER_CELL = 25000
INDIA_BBOX = [68.0, 6.0, 98.0, 36.0]

SPEED_MAP = {
    "motorway": 80, "motorway_link": 55, "trunk": 65, "trunk_link": 45,
    "primary": 50, "primary_link": 38, "secondary": 42, "secondary_link": 32,
    "tertiary": 35, "tertiary_link": 28, "unclassified": 28, "residential": 24,
    "living_street": 16, "service": 18, "track": 15, "pedestrian": 5,
    "footway": 5, "cycleway": 15, "path": 8, "steps": 4,
}
CAR_HW = {"motorway","motorway_link","trunk","trunk_link","primary","primary_link","secondary","secondary_link","tertiary","tertiary_link","unclassified","residential","living_street","service"}
BIKE_HW = {"trunk","trunk_link","primary","primary_link","secondary","secondary_link","tertiary","tertiary_link","unclassified","residential","living_street","service","track","cycleway"}
WALK_SKIP = {"motorway", "motorway_link"}
BACKBONE_HW = {"motorway","motorway_link","trunk","trunk_link"}

def haversine_m(lng1, lat1, lng2, lat2):
    R = 6371000.0
    dlat, dlng = math.radians(lat2 - lat1), math.radians(lng2 - lng1)
    a = math.sin(dlat/2)**2 + math.cos(math.radians(lat1))*math.cos(math.radians(lat2))*math.sin(dlng/2)**2
    return 2.0 * R * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))

def classify_way(tags):
    hw = tags.get("highway", "")
    speed = SPEED_MAP.get(hw, 22)
    car, bike, walk = hw in CAR_HW, hw in BIKE_HW, hw not in WALK_SKIP
    if tags.get("access") in ("no", "private"): car = bike = False
    if tags.get("motor_vehicle") == "no" or tags.get("motorcar") == "no": car = False
    if tags.get("motorcycle") == "no": bike = False
    if tags.get("foot") == "no": walk = False
    ow = tags.get("oneway", "")
    return car, bike, walk, speed, (ow in ("yes", "1", "true") or tags.get("junction") == "roundabout"), (ow == "-1")

def poi_priority(tags):
    if tags.get("railway") in ("station", "halt") or tags.get("aeroway") == "aerodrome": return 100
    if tags.get("place") in ("city", "town", "suburb", "neighbourhood", "locality"): return 90
    if tags.get("place") == "village": return 80
    if tags.get("amenity") in ("hospital","clinic","college","university","bus_station","police","bank","fuel","pharmacy"): return 85
    if tags.get("amenity"): return 70
    if tags.get("shop") or tags.get("tourism"): return 60
    return 20 if tags.get("highway") else 40

class PackBuilder(osmium.SimpleHandler):
    def __init__(self, label, include_places=True, allowed_hw=None):
        super().__init__()
        self.label, self.include_places, self.allowed_hw = label, include_places, allowed_hw
        self.osm_to_idx, self.node_lng, self.node_lat, self.adj = {}, [], [], []
        self.name_offsets, self.name_chunks, self.name_bytes, self.edge_count = {}, [b"\x00"], 1, 0
        self.places, self.seen_places, self.grid = [], set(), {}

    def _get_idx(self, oid, lon, lat):
        idx = self.osm_to_idx.get(oid)
        if idx is not None: return idx
        idx = len(self.node_lng)
        self.osm_to_idx[oid] = idx
        self.node_lng.append(lon); self.node_lat.append(lat); self.adj.append([])
        return idx

    def _name_off(self, name):
        clean = (name or "").strip()
        if not clean: return 0
        if clean in self.name_offsets: return self.name_offsets[clean]
        off = self.name_bytes
        b = clean.encode("utf-8") + b"\x00"
        self.name_offsets[clean] = off; self.name_chunks.append(b); self.name_bytes += len(b)
        return off

    def _add_place(self, tags, lon, lat):
        name = (tags.get("name") or tags.get("name:en") or "").strip()
        if len(name) < 2: return
        area = tags.get("addr:suburb") or tags.get("addr:neighbourhood") or tags.get("addr:city") or self.label
        gkey = f"{lat:.3f},{lon:.3f}"
        self.grid.setdefault(gkey, f"{name}, {area}")
        dedup = f"{name.lower()}|{gkey}"
        if dedup in self.seen_places: return
        self.seen_places.add(dedup)
        cat = tags.get("amenity") or tags.get("shop") or tags.get("railway") or tags.get("aeroway") or tags.get("place") or "place"
        self.places.append((poi_priority(tags), {"n": name, "a": area, "t": cat, "lat": round(lat, 5), "lng": round(lon, 5)}))

    def node(self, n):
        if self.include_places and n.tags and n.location.valid() and ("name" in n.tags or "name:en" in n.tags):
            self._add_place(n.tags, n.location.lon, n.location.lat)

    def way(self, w):
        if not w.tags: return
        pts = [(nd.ref, nd.location.lon, nd.location.lat) for nd in w.nodes if nd.location.valid()]
        if not pts: return
        if self.include_places and ("name" in w.tags or "name:en" in w.tags):
            m = pts[len(pts)//2]; self._add_place(w.tags, m[1], m[2])
        hw = w.tags.get("highway")
        if not hw or w.tags.get("area") == "yes" or len(pts) < 2: return
        if self.allowed_hw is not None and hw not in self.allowed_hw: return
        car, bike, walk, speed, ow_f, ow_r = classify_way(w.tags)
        if not (car or bike or walk): return
        noff = self._name_off(w.tags.get("name") or w.tags.get("ref") or hw)
        for i in range(len(pts) - 1):
            id1, x1, y1 = pts[i]; id2, x2, y2 = pts[i + 1]
            if id1 == id2: continue
            d = max(1, min(65535, round(haversine_m(x1, y1, x2, y2))))
            u, v = self._get_idx(id1, x1, y1), self._get_idx(id2, x2, y2)
            ff = (1 if car and not ow_r else 0)|(2 if bike and not ow_r else 0)|(4 if walk else 0)|(8 if ow_f or ow_r else 0)
            fr = (1 if car and not ow_f else 0)|(2 if bike and not ow_f else 0)|(4 if walk else 0)|(8 if ow_f or ow_r else 0)
            if ff & 7: self.adj[u].append((v, d, ff, speed, noff)); self.edge_count += 1
            if fr & 7: self.adj[v].append((u, d, fr, speed, noff)); self.edge_count += 1

def write_smrt(path, bbox, b):
    n, e = len(b.node_lng), b.edge_count
    nt = b"".join(b.name_chunks)
    hdr = struct.pack("<4sHH4fIII", b"SMRT", 1, 0, *map(float, bbox), n, e, len(nt))
    nb = bytearray(n * 8); ob = bytearray((n + 1) * 4); eb = bytearray(e * 12)
    off = pos = 0
    for i in range(n):
        struct.pack_into("<2f", nb, i * 8, b.node_lng[i], b.node_lat[i])
        struct.pack_into("<I", ob, i * 4, off)
        for edge in b.adj[i]:
            struct.pack_into("<IHBBI", eb, pos, *edge); pos += 12
        off += len(b.adj[i])
    struct.pack_into("<I", ob, n * 4, off)
    with gzip.open(path, "wb", compresslevel=9) as f:
        f.write(hdr); f.write(nb); f.write(ob); f.write(eb); f.write(nt)
    return os.path.getsize(path), n, e

# Build backbone, towns index, and grid packs, then auto-upload via Kaggle Secret HF_TOKEN:
from kaggle_secrets import UserSecretsClient
from huggingface_hub import HfApi

shutil.rmtree(TMP_DIR, ignore_errors=True); os.makedirs(TMP_DIR, exist_ok=True); os.makedirs(GRID_DIR, exist_ok=True)
bb_pbf = f"{TMP_DIR}/bb.osm.pbf"
subprocess.run(["osmium", "tags-filter", "-o", bb_pbf, "--overwrite", RAW_PBF, "w/highway=motorway,motorway_link,trunk,trunk_link"], check=True)
bb_h = PackBuilder("India", False, BACKBONE_HW); bb_h.apply_file(bb_pbf, locations=True, idx="sparse_mem_array")
bb_out = f"{PACKS_DIR}/india-backbone-route-v{PACK_VERSION}.bin.gz"
bb_sz, bb_n, bb_e = write_smrt(bb_out, INDIA_BBOX, bb_h); del bb_h; os.remove(bb_pbf); gc.collect()

# Upload immediately after build completes
api = HfApi(token=UserSecretsClient().get_secret("HF_TOKEN"))
api.upload_folder(folder_path=PACKS_DIR, path_in_repo="packs", repo_id=HF_REPO_ID, repo_type="dataset")
print(f"✅ Refreshed backbone v{PACK_VERSION} ({bb_sz/1e6:.1f} MB) and uploaded!")
```

---

## 2. Split Heavy Metro Squares into `1°×1°` (~4× Smaller for Low-RAM Phones)

Use this to shrink dense `2°×2°` squares like **Delhi (`in_28_76` ~62 MB)**, **Mumbai (`in_18_72` ~31 MB)**, **Hyderabad/Warangal (`in_16_78` ~30 MB)**, **Kolkata (`in_22_88` ~38 MB)**, and **Bihar (`in_24_84` ~44 MB)** into four smaller `1°×1°` squares each.

```python
HEAVY_CELLS = [
    [76, 28, 78, 30],  # Delhi NCR (in_28_76)
    [72, 18, 74, 20],  # Mumbai (in_18_72)
    [78, 16, 80, 18],  # Hyderabad + Warangal (in_16_78)
    [86, 22, 88, 24],  # Asansol / Durgapur (in_22_86)
    [88, 22, 90, 24],  # Kolkata (in_22_88)
    [84, 24, 86, 26],  # Patna / Bihar (in_24_84)
    [74, 30, 76, 32],  # Punjab (in_30_74)
    [76, 30, 78, 32],  # Chandigarh / Haryana (in_30_76)
]

sub_cells = []
for (x0, y0, x1, y1) in HEAVY_CELLS:
    for lat in range(y0, y1):
        for lon in range(x0, x1):
            sub_cells.append({"id": f"in1_{lat}_{lon}", "bbox": [float(lon), float(lat), float(lon+1), float(lat+1)]})

# Pass sub_cells into: osmium extract -s simple -c cfg.json --overwrite india-latest.osm.pbf
# Convert each with PackBuilder + write_smrt, upload to packs/grid/, and place them BEFORE
# the larger 2x2 entries in cities-manifest.json so phones pick the smaller 1x1 square first!
```

---

## 3. Expand Worldwide (Europe / Southeast Asia / Any Country)

Your Supermaps app needs **zero code rewrite** to expand outside India — just run the same builder on a different Geofabrik file and store outputs under `regions/{region_name}/`.

| Region | Geofabrik Download URL | Suggested `BBOX` |
|---|---|---|
| **Thailand** | `https://download.geofabrik.de/asia/thailand-latest.osm.pbf` | `[97.3, 5.6, 105.7, 20.5]` |
| **Malaysia / SG / BN** | `https://download.geofabrik.de/asia/malaysia-singapore-brunei-latest.osm.pbf` | `[99.5, 0.8, 119.3, 7.5]` |
| **Indonesia** | `https://download.geofabrik.de/asia/indonesia-latest.osm.pbf` | `[95.0, -11.0, 141.0, 6.2]` |
| **United Kingdom** | `https://download.geofabrik.de/europe/great-britain-latest.osm.pbf` | `[-8.6, 49.8, 1.8, 60.9]` |
| **Germany** | `https://download.geofabrik.de/europe/germany-latest.osm.pbf` | `[5.8, 47.2, 15.1, 55.1]` |

1. Download that country's `.osm.pbf` instead of `india-latest.osm.pbf`.
2. Build `{region}-backbone-route-v1.bin.gz`, `{region}-towns-v1.json.gz`, and `2°×2°` grid packs (`{prefix}_{lat}_{lon}`).
3. Upload to `packs/regions/{region}/` on Hugging Face (and/or Cloudflare R2).
4. Append the new entries to `supermaps/packs/cities-manifest.json`. Phones automatically download only the square where the rider is located!

---

## 4. Add Cloudflare R2 as Primary CDN Mirror (Zero Egress, 0 Worker Requests for Maps)

For high traffic (lakhs of users across multiple apps), serve `india.pmtiles` and `packs/` directly from a **Cloudflare R2** custom domain so **0 Worker requests** are used for maps and bandwidth stays **$0 forever**:

1. **Create R2 bucket & custom domain**
   - In Cloudflare Dashboard → **R2** → create bucket `supermaps-maps`.
   - Open bucket **Settings → Custom Domains** → connect `maps.rydealot.com` (or your own subdomain).
2. **Add CORS policy** (bucket **Settings → CORS Policy**):
```json
[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["Range", "If-Match", "If-Range", "Content-Type"],
    "ExposeHeaders": ["Content-Range", "Accept-Ranges", "Content-Length", "ETag"],
    "MaxAgeSeconds": 86400
  }
]
```
3. **Upload `india.pmtiles` + `packs/` via `rclone` (fast, resumable, preserves structure)**:
```bash
# Configure rclone remote "r2" using your R2 API token (never commit keys!)
rclone copy ./india.pmtiles r2:supermaps-maps/ --header-upload "Cache-Control: public, max-age=31536000, immutable"
rclone copy ./packs r2:supermaps-maps/packs/ --header-upload "Cache-Control: public, max-age=31536000, immutable"
rclone copyto ./packs/cities-manifest.json r2:supermaps-maps/packs/cities-manifest.json --header-upload "Cache-Control: public, max-age=300"
```
4. **Activate R2 globally with ONE line** (Hugging Face stays automatic failover!):
   - Add `window.SUPERMAPS_R2_BASE_URL = 'https://maps.rydealot.com';` before loading `supermaps.js`, `supermaps-adapter.js`, or `city-pack-engine.js` — **or** set `"r2BaseUrl": "https://maps.rydealot.com"` in `supermaps/packs/cities-manifest.json`.
   - Supermaps automatically tries **R2 first** for `india.pmtiles`, `india-backbone-route-v1.bin.gz`, `india-towns-v1.json.gz`, and all `112` grid packs, validates magic bytes (`SMRT`, gzipped JSON, `PMTiles` v3), and falls back silently to Hugging Face if R2 is unreachable.

5. **Optional Worker API migration**
   - When deploying `supermaps/worker.js`, apply `supermaps/migrations/001_supermaps_hazards.sql` to your Cloudflare D1 database:
```bash
npx wrangler d1 execute supermaps-db --file=./supermaps/migrations/001_supermaps_hazards.sql
```
