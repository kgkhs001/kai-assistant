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
  for (const name of ["memory_search", "screenshot", "ui_elements", "click", "type_text", "press_keys", "menu_click", "applescript", "open", "ocr_document", "send_imessage"]) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
  for (const name of ["threads_list", "thread_history", "show", "hud_present", "hud_open", "hud_close", "away_mode", "parked_list", "parked_answer", "pw_run", "pw_flow_run", "pw_flow_save", "pw_read"]) assert.ok(names.includes(name), `missing ${name}`);
  // Gone on Dec 12: his calendar (disconnected), Kai's own desktop and its own browser window (the desk).
  for (const name of ["calendar_events", "desktop_open", "desktop_look", "desk_open", "desk_read"]) assert.ok(!names.includes(name), `still there: ${name}`);
  // At his level (money), texting as him doesn't stop to ask.
  const send = tools.find((t) => t.name === "send_imessage");
  assert.equal((send?._meta as Record<string, unknown> | undefined)?.["anthropic/requiresUserInteraction"], undefined);
  const res = await client.callTool({ name: "clipboard_read", arguments: {} });
  assert.ok(Array.isArray(res.content));
  await client.close();
});
