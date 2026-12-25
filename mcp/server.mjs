/** Plain Node host for the connector (used by the Hugging Face Space). */
import http from "node:http";
import app from "./api/mcp.js";
http.createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  if (path !== "/mcp") { res.writeHead(path === "/" ? 200 : 404, { "content-type": "text/plain; charset=utf-8" }); return res.end("מערכת ראדר · MCP: /mcp"); }
  try {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 100_000) { res.writeHead(413); return res.end(); } chunks.push(c); }
    const r = await app.fetch(new Request("https://" + (req.headers.host || "localhost") + "/mcp", { method: req.method, headers: Object.entries(req.headers).filter(([, v]) => typeof v === "string"), body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    if (r.body) for await (const c of r.body) res.write(c);
    res.end();
  } catch (e) { console.error(e); if (!res.headersSent) res.writeHead(500); res.end(); }
}).listen(process.env.PORT || 7860);
