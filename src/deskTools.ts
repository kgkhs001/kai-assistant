// The desk, as tools: Kai's own browser (desk.ts). Reading is free; opening, pressing and typing go through the usual
// review; anything that looks like paying or deleting waits for his yes (confirm: true is what puts the question to him).

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { config } from "./config.js";
import { desk, NeedsYes, pageText } from "./desk.js";

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Result = { content: Content[]; isError?: boolean };
const text = (t: string, isError = false): Result => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });
const guard = async (fn: () => Promise<string>): Promise<Result> => {
  try {
    return text(await fn());
  } catch (e) {
    // Not a failure: the next call (with confirm) is what asks him.
    if (e instanceof NeedsYes) return text(e.message);
    return text(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
  }
};

const which = {
  index: z.number().int().min(0).optional().describe("The control's number from the last desk_read / desk_open"),
  text: z.string().max(120).optional().describe("Or the words on it, if only one control says that"),
  what: z.string().min(2).max(140).describe("What this is and why, in plain words: 'the Search button on the rates page'"),
  confirm: z.boolean().optional().describe(`Only after being told this control pays for or deletes something: true puts the question to ${config.user}`),
};

export function deskTools(opts: { background?: boolean } = {}) {
  const tools = [
    tool(
      "desk_open",
      `Open a web page on your own desk: a browser of your own that has no window, so nothing shows on ${config.user}'s screen and his browser, mouse and keyboard are untouched. This is the way to use a website while he works, and the only way from a background task. Returns the page's text and its controls, numbered. Prefer a CLI or an API when one exists; use the desk for sites that only have a web page. It's signed in only to what he has signed it in to (desk_show).`,
      { url: z.string().min(3).max(2000) },
      async ({ url }) => guard(async () => pageText(await desk.open(url))),
    ),
    tool(
      "desk_read",
      "Read the page your desk browser is on now: its text and its controls, numbered. max_chars for long pages (default 6000).",
      { max_chars: z.number().int().min(500).max(40_000).optional() },
      async ({ max_chars }) => guard(async () => pageText(await desk.read(max_chars ?? 6000))),
    ),
    tool(
      "desk_click",
      "Press a control on your desk browser's page (a link, button, tab, checkbox), then get the page as it is afterwards.",
      which,
      async ({ index, text: words, confirm }) =>
        guard(async () => {
          const r = await desk.click({ index, text: words }, confirm === true);
          return `Pressed "${r.label}".\n\n${pageText(r.view)}`;
        }),
    ),
    tool(
      "desk_type",
      "Type into a field on your desk browser's page (it replaces what's there). enter: true presses Return after, to submit a search or a form. Never for passwords or card numbers: those are his to type (desk_show).",
      { ...which, value: z.string().max(5000), enter: z.boolean().optional() },
      async ({ index, text: words, value, enter, confirm }) =>
        guard(async () => {
          const r = await desk.type({ index, text: words }, value, { enter, allowed: confirm === true });
          return `Typed into "${r.label}"${enter ? " and pressed Return" : ""}.\n\n${pageText(r.view)}`;
        }),
    ),
    tool("desk_shot", "A picture of the page your desk browser is on, when the layout matters or the text doesn't explain what you're seeing.", {}, async () => {
      try {
        const jpeg = await desk.shot();
        return { content: [{ type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }, { type: "text", text: `Your desk browser, at ${desk.lastUrl || "the current page"}.` }] } as Result;
      } catch (e) {
        return text(`Error: ${e instanceof Error ? e.message : String(e)}`, true);
      }
    }),
    tool("desk_close", "Close your desk browser (it also closes by itself after ten idle minutes). Its sign-ins are kept.", {}, async () =>
      guard(async () => {
        await desk.close();
        return "Closed.";
      }),
    ),
  ];
  const show = tool(
    "desk_show",
    `Put your desk browser on ${config.user}'s screen as a real window, so he can sign in to a site himself (you never type passwords). When he closes that window, your desk is signed in from then on. Say in a few words what he needs to do.`,
    { url: z.string().max(2000).optional() },
    async ({ url }) =>
      guard(async () => {
        await desk.show(url);
        return "Opened on his screen. He signs in and closes the window; after that the desk has the sign-in.";
      }),
  );
  // A background task can't put a window on his screen.
  return opts.background ? tools : [...tools, show];
}
