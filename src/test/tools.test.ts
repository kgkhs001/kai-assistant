import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createJarvisServer } from "../tools.js";

// One tool with a schema the MCP layer can't describe hides ALL of Jarvis's tools from the model,
// so list them exactly the way the engine does.
test("every Jarvis tool is visible to the model", async () => {
  const server = createJarvisServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const name of ["memory_search", "calendar_events", "screenshot", "ui_elements", "click", "type_text", "press_keys", "menu_click", "applescript", "open", "ocr_document", "send_imessage"]) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
  const send = tools.find((t) => t.name === "send_imessage");
  assert.equal((send?._meta as Record<string, unknown> | undefined)?.["anthropic/requiresUserInteraction"], true);
  const res = await client.callTool({ name: "clipboard_read", arguments: {} });
  assert.ok(Array.isArray(res.content));
  await client.close();
});
