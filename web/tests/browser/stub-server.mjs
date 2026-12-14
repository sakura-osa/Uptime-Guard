// Stub API + static server for the real (unbundled) frontend. Usage: node server.mjs <distDir> <port> [targets]
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const [dist, port = "8099", nTargets = "150", pattern = "mixed"] = process.argv.slice(2);
const N = Number(nTargets);
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

let tick = 0;
const entities = Array.from({ length: N }, (_, i) => {
  let tagCount = i % 7 === 0 ? 9 : i % 5 === 0 ? 5 : i % 3 === 0 ? 2 : 0; // varied -> varied row heights
  if (pattern === "split") tagCount = i < N / 2 ? 0 : 9; // compact first half, tall second half
  return {
    id: i + 1,
    name: `Target ${i + 1} ${i % 11 === 0 ? "with a rather long descriptive name that will be truncated" : ""}`,
    url: `https://example.com/${i + 1}`,
    check_type: "http",
    description: pattern === "split" ? (i < N / 2 ? "" : `Description ${i + 1}`) : i % 4 === 0 ? `Description for ${i + 1}` : "",
    tags: Array.from({ length: tagCount }, (_, k) => `tag-number-${k}`).join(","),
    is_enabled: true,
  };
});
// Groups: 3 big groups so that each group body is virtualised (> 64 rows) in grouped mode.
const groupsDef = [
  { id: 1, name: "Alpha", slice: [0, Math.floor(N * 0.5)] },
  { id: 2, name: "Beta", slice: [Math.floor(N * 0.5), Math.floor(N * 0.8)] },
  { id: 3, name: "Gamma", slice: [Math.floor(N * 0.8), N] },
];
const tree = () => groupsDef.map((g) => ({ id: g.id, name: g.name, is_enabled: true, description: "", tags: "", entities: entities.slice(...g.slice) }));

const blocks = (id, n) => Array.from({ length: n }, (_, k) => ({
  bucket_start: new Date(Math.floor(Date.now() / 120000) * 120000 - (n - k) * 120000).toISOString(), // aligned like real server buckets
  // Realistic refresh: most targets are unchanged between ticks, about 1 in 20 flips its newest block.
  status: (id * 7 + k) % 23 === 0 || (k === n - 1 && (id + tick) % 20 === 0) ? 0 : 1,
  count: 4,
}));
const latency = (id) => Array.from({ length: 36 }, (_, k) => ({
  bucket_start: new Date(Math.floor(Date.now() / 600000) * 600000 - (36 - k) * 600000).toISOString(),
  status: 1, latency_avg_ms: 100 + ((id * 13 + k * 7 + Math.floor(tick / 10)) % 300), latency_max_ms: 500, latency_last_ms: 120, count: 5,
}));

let curReq = null;
const json = (res, obj, status = 200) => {
  const body = Buffer.from(JSON.stringify(obj));
  const headers = { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*", vary: "Accept-Encoding" };
  if (process.env.GZIP && body.length > 1024 && /gzip/.test(res.req?.headers["accept-encoding"] || "")) {
    headers["content-encoding"] = "gzip"; res.writeHead(status, headers); return res.end(zlib.gzipSync(body, { level: 5 }));
  }
  res.writeHead(status, headers); res.end(body);
};

http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method === "OPTIONS") { res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }); return res.end(); }
  if (process.env.API_DELAY_MS && u.pathname.startsWith("/api/")) { const d = Number(process.env.API_DELAY_MS); const _end = res.end.bind(res); res.end = (...a) => setTimeout(() => _end(...a), d); }
  const p = u.pathname;
  if (p === "/config.json") return json(res, JSON.parse(fs.readFileSync(path.join(dist, "config.json.template"), "utf8").replace(/\{\{[a-z_]+\}\}/g, "")
      .replace('"api_base_url": ""', `"api_base_url": "http://localhost:${port}"`)));
  if (p.startsWith("/api/v1/")) {
    const q = u.searchParams;
    const ids = (q.get("entity_ids") || "").split(",").filter(Boolean).map(Number);
    if (p === "/api/v1/config/intervals") return json(res, { interval: 120, max_blocks: 72, timespan_hours: 6 });
    if (p === "/api/v1/config/public") return json(res, {});
    if (p === "/api/v1/entities/tree") return json(res, tree());
    if (p === "/__tick") { tick = Number(q.get("n")) || 0; return json(res, { tick }); }
    if (p === "/api/v1/stats/batch/timespan") { if (!process.env.MANUAL_TICK) tick++; return json(res, Object.fromEntries(ids.map((id) => [String(id), blocks(id, 60)]))); }
    if (p === "/api/v1/stats/latency/batch/timespan") return json(res, Object.fromEntries(ids.map((id) => [String(id), latency(id)])));
    if (p === "/api/v1/stats/retention") return json(res, {});
    return json(res, {});
  }
  let f = path.join(dist, p === "/" ? "index.html" : p);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(dist, "index.html");
  res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(f).pipe(res);
}).listen(Number(port), () => console.log("listening", port));
