import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import handler from "./api/slack.js";
const types = {
  "/": "text/html",
  "/style.css": "text/css",
  "/app.js": "text/javascript",
};
createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/api/slack") return handler(req, res);
  if (!Object.hasOwn(types, path)) {
    res.writeHead(404);
    return res.end();
  }
  res.setHeader("Content-Type", types[path]);
  res.end(await readFile("public" + (path === "/" ? "/index.html" : path)));
}).listen(3000, "127.0.0.1");
