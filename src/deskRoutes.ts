// The web side of Kai's desk (desk.ts): the page that shows what its own browser is looking at, and the picture behind it.

import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { config } from "./config.js";
import { desk } from "./desk.js";

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};

/** Handles /desk and /api/desk…; false means "not mine". The caller has already checked the request is from this Mac. */
export async function deskRoute(req: http.IncomingMessage, res: http.ServerResponse, p: string, uiDir: string, readBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>): Promise<boolean> {
  if (req.method === "GET" && (p === "/desk" || p === "/desk.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    res.end(fs.readFileSync(path.join(uiDir, "desk.html")));
    return true;
  }
  if (req.method === "GET" && p === "/api/desk") {
    // Looking never starts the browser: an idle desk shows its last picture.
    const d = await desk.peek();
    json(res, 200, { name: config.name, running: d.running, url: d.url, at: d.at ?? null });
    return true;
  }
  if (req.method === "GET" && p === "/api/desk/shot") {
    const d = await desk.peek();
    if (!d.jpeg) {
      json(res, 404, { error: "nothing to show yet" });
      return true;
    }
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": d.jpeg.length, "Cache-Control": "no-store" });
    res.end(d.jpeg);
    return true;
  }
  if (req.method === "POST" && p === "/api/desk/show") {
    const body = await readBody(req);
    await desk.show(typeof body.url === "string" && body.url ? body.url : undefined);
    json(res, 200, { ok: true });
    return true;
  }
  return false;
}
