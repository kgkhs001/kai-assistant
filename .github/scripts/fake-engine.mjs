// A stand-in for the engine's HTTP API, for windows\talk.ps1 -SelfTest in CI: the same /api/chat server-sent events
// the real engine sends (session, text, tool, approval, done), and /api/approve.
import http from "node:http";

const port = Number(process.argv[2] ?? 4199);
let approved = null;
const waiters = [];

http
  .createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    if (req.method === "GET" && req.url === "/api/status") return res.end(JSON.stringify({ ok: true, name: "Kai" }));
    if (req.method === "POST" && req.url === "/api/approve") {
      approved = body;
      console.log("approve", JSON.stringify(body));
      waiters.splice(0).forEach((w) => w());
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === "POST" && req.url === "/api/chat") {
      console.log("chat", JSON.stringify(body));
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const ok = body.channel === "voice" && body.voice === true && body.resumeChannel === true && body.prompt === "hello";
      if (!ok) {
        send("done", { text: "", error: `unexpected request ${raw}` });
        return res.end();
      }
      send("session", { sessionId: "selftest-session" });
      res.write(": ping\n\n");
      send("tool", { type: "tool", summary: "Looking it up…" });
      send("text", { delta: "Hello there. " });
      send("text", { delta: "This is Kai. " });
      approved = null;
      send("approval", { id: "a1", summary: "send the test email" });
      await new Promise((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 10_000);
      });
      send("text", { delta: approved?.approve === true && approved?.id === "a1" ? "All done." : "Approval never came." });
      send("done", { text: "Hello there. This is Kai. All done.", sessionId: "selftest-session" });
      return res.end();
    }
    res.writeHead(404).end("{}");
  })
  .listen(port, "127.0.0.1", () => console.log(`fake engine on ${port}`));
