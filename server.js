// Photo Display server — no dependencies. Run: node server.js [port]
// Features: static web, /api/photos (folder slideshow), /media/* streaming,
// remote control relay for phones on the same Wi-Fi (/remote page).
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = parseInt(process.argv[2] || process.env.PORT || "5173", 10);
const ROOT = __dirname;
const PHOTOS_DIR = path.join(ROOT, "photos");
fs.mkdirSync(PHOTOS_DIR, { recursive: true });
const UPLOADS_DIR = path.join(ROOT, "uploads");
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  ".ico": "image/x-icon",
};
const MEDIA_EXT = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
};
const ACTIONS = ["next", "prev", "toggle", "play", "pause", "first", "last", "present", "exit", "shuffle", "clear", "layout", "fit", "tv", "tvOn", "tvOff", "qrToggle"];

let displayState = null;      // last state reported by the display page
let pendingCommand = null;    // {action, ts}

function readBody(req, cb) {
  let data = "";
  req.on("data", c => { data += c; if (data.length > 1e6) req.destroy(); });
  req.on("end", () => { try { cb(JSON.parse(data || "{}")); } catch { cb({}); } });
}
function sendJson(res, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}
function serveFile(req, res, filePath) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("404 - ไม่พบไฟล์นี้"); }
    const type = TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? parseInt(m[2], 10) : st.size - 1;
        if (start < st.size) {
          res.writeHead(206, {
            "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${st.size}`,
            "Accept-Ranges": "bytes", "Content-Length": end - start + 1,
          });
          return fs.createReadStream(filePath, { start, end }).pipe(res);
        }
      }
    }
    res.writeHead(200, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": st.size });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const p = url.pathname;

    // ---- Folder slideshow API ----
    if (p === "/api/photos" && req.method === "GET") {
      const files = [];
      const scan = (dir, urlPrefix, fromUpload) => {
        let names = [];
        try { names = fs.readdirSync(dir); } catch { return; }
        for (const name of names) {
        const ext = path.extname(name).toLowerCase();
        if (!MEDIA_EXT[ext]) continue;
        try {
          const st = fs.statSync(path.join(dir, name));
          if (st.isFile()) files.push({ name, url: urlPrefix + encodeURIComponent(name), type: MEDIA_EXT[ext], size: st.size, fromUpload });
        } catch {}
      }
      };
      scan(PHOTOS_DIR, "/media/", false);
      scan(UPLOADS_DIR, "/uploads/", true);
      files.sort((a, b) => a.name.localeCompare(b.name, "th", { numeric: true }));
      return sendJson(res, { folder: PHOTOS_DIR, files, uploads: files.filter(f => f.fromUpload).length });
    }
    if (p.startsWith("/media/")) {
      const name = path.basename(decodeURIComponent(p.slice("/media/".length)));
      return serveFile(req, res, path.join(PHOTOS_DIR, name));
    }
    if (p.startsWith("/uploads/")) {
      const name = path.basename(decodeURIComponent(p.slice("/uploads/".length)));
      return serveFile(req, res, path.join(UPLOADS_DIR, name));
    }

    // ---- Mobile upload (QR code) ----
    if ((p === "/upload" || p === "/upload.html") && req.method === "GET") {
      return serveFile(req, res, path.join(ROOT, "upload.html"));
    }
    if (p === "/api/upload" && req.method === "POST") {
      const boundary = (req.headers["content-type"] || "").match(/boundary=(?:"([^"]+)"|([^;]+))/);
      if (!boundary) { res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: "bad content-type" })); }
      const bnd = Buffer.from("--" + (boundary[1] || boundary[2]));
      const chunks = []; let total = 0;
      req.on("data", c => { chunks.push(c); total += c.length; if (total > 60 * 1024 * 1024) req.destroy(); });
      req.on("end", () => {
        try {
          const buf = Buffer.concat(chunks);
          let idx = 0, filePart = null, uploader = "";
          while (true) {
            const start = buf.indexOf(bnd, idx);
            if (start < 0) break;
            let cursor = start + bnd.length;
            if (buf[cursor] === 45 && buf[cursor + 1] === 45) break; // end marker
            if (buf[cursor] === 13 && buf[cursor + 1] === 10) cursor += 2;
            const headerEnd = buf.indexOf("\r\n\r\n", cursor);
            if (headerEnd < 0) break;
            const header = buf.slice(cursor, headerEnd).toString("utf8");
            const dataStart = headerEnd + 4;
            const next = buf.indexOf(bnd, dataStart);
            let dataEnd = next - 2; // strip CRLF before boundary
            if (dataEnd < dataStart) dataEnd = dataStart;
            const nameM = /name="([^"]+)"/.exec(header);
            const fileM = /filename="([^"]*)"/.exec(header);
            const field = nameM ? nameM[1] : "";
            if (field === "file" && fileM && fileM[1]) {
              filePart = { filename: fileM[1], data: buf.slice(dataStart, dataEnd) };
            } else if (field === "uploader") {
              uploader = buf.slice(dataStart, dataEnd).toString("utf8").trim().slice(0, 40);
            }
            idx = dataStart;
          }
          if (!filePart || !filePart.data.length) throw new Error("ไม่พบไฟล์ที่อัปโหลด");
          const ext = path.extname(filePart.filename).toLowerCase();
          const type = MEDIA_EXT[ext];
          if (!type) throw new Error("รองรับเฉพาะไฟล์ภาพและวิดีโอ");
          const safeBase = path.basename(filePart.filename, ext).replace(/[^\wก-๙-]+/g, "_").slice(0, 60) || "photo";
          const stamp = new Date();
          const pad = n => String(n).padStart(2, "0");
          const ts = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
          let stored = `${ts}_${safeBase}${ext}`;
          let n = 1;
          while (fs.existsSync(path.join(UPLOADS_DIR, stored))) stored = `${ts}_${safeBase}-${++n}${ext}`;
          fs.writeFileSync(path.join(UPLOADS_DIR, stored), filePart.data);
          const displayName = uploader ? `${uploader} • ${filePart.filename}` : filePart.filename;
          return sendJson(res, { ok: true, name: displayName, file: stored, url: "/uploads/" + encodeURIComponent(stored), type, size: filePart.data.length });
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }

    // ---- Remote control relay ----
    if (p === "/api/state" && req.method === "POST") {
      return readBody(req, body => { displayState = { ...body, serverTs: Date.now() }; sendJson(res, { ok: true }); });
    }
    if (p === "/api/state" && req.method === "GET") {
      return sendJson(res, displayState || { online: false });
    }
    if (p === "/api/command" && req.method === "POST") {
      return readBody(req, body => {
        if (ACTIONS.includes(body.action)) pendingCommand = { action: body.action, value: body.value || null, ts: Date.now() };
        sendJson(res, { ok: !!pendingCommand, command: pendingCommand });
      });
    }
    if (p === "/api/command" && req.method === "GET") {
      return sendJson(res, pendingCommand || { action: null, ts: 0 });
    }
    if (p === "/remote" || p === "/remote.html") {
      return serveFile(req, res, path.join(ROOT, "remote.html"));
    }

    // ---- Static files ----
    let urlPath = decodeURIComponent(p);
    if (urlPath === "/") urlPath = "/index.html";
    const filePath = path.join(ROOT, urlPath);
    if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end("Forbidden"); }
    serveFile(req, res, filePath);
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Photo Display พร้อมใช้งานที่ http://127.0.0.1:${PORT}`);
  console.log(`โฟลเดอร์ภาพ: ${PHOTOS_DIR}`);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === "IPv4" && !n.internal) {
        console.log(`รีโมทจากมือถือ (Wi-Fi เดียวกัน): http://${n.address}:${PORT}/remote`);
      }
    }
  }
  console.log("กด Ctrl+C เพื่อหยุดเซิร์ฟเวอร์");
});
