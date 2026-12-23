import { createServer } from "node:http";
import { Readable } from "node:stream";
import worker from "./src/index.js";

const port = Number(process.env.PORT) || 3000;

function workerEnv() {
  return {
    PROXY_KEY: process.env.PROXY_KEY || "",
    PROXY_HOSTS: process.env.PROXY_HOSTS || "",
    MIYAMI_ORIGINS: process.env.MIYAMI_ORIGINS || "",
  };
}

const server = createServer(async (req, res) => {
  try {
    const host = req.headers.host || `localhost:${port}`;
    const url = new URL(req.url || "/", `http://${host}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry));
      else if (value !== undefined) headers.set(name, value);
    }
    const request = new Request(url, { method: req.method || "GET", headers });
    const response = await worker.fetch(request, workerEnv());
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    if (!response.body) {
      res.end();
      return;
    }
    const body = Readable.fromWeb(response.body);
    body.on("error", () => res.destroy());
    res.on("close", () => body.destroy());
    body.pipe(res);
  } catch (error) {
    console.error("proxy server error:", error);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end("Internal Server Error");
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`miyami-proxy listening on :${port}`);
});
