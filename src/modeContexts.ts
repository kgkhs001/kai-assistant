// The live context for build and ops modes (SEO and trading register theirs in seo.ts and market.ts): what a
// conversation or task in that mode should know before it starts, worked out fresh each time.

import fs from "node:fs";
import path from "node:path";
import { companies } from "./companies.js";
import { paths } from "./config.js";
import { registerContext } from "./modes.js";
import { listProjects, tildify } from "./projects.js";

/** The framework versions a project is on, so docs are read for those versions. */
export function stackOf(dir: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const all = { ...pkg.devDependencies, ...pkg.dependencies };
    const keys = ["next", "react", "@prisma/client", "@supabase/supabase-js", "stripe", "tailwindcss", "vite", "typescript", "playwright", "@playwright/test", "vitest"];
    return keys.filter((k) => all[k]).map((k) => `${k} ${String(all[k]).replace(/^[\^~]/, "")}`).join(", ");
  } catch {
    return "";
  }
}

registerContext("build", () => {
  const mine = new Set(companies().flatMap((c) => c.projects ?? []));
  const lines: string[] = [];
  for (const p of listProjects()) {
    if (p.discovered || !p.path || !fs.existsSync(p.path)) continue;
    const bits = [`${p.name} (${tildify(p.path)}${p.prod ? `, live at ${p.prod}` : ""}${mine.has(p.key) ? ", a company product" : ""})`];
    const stack = stackOf(p.path);
    if (stack) bits.push(`on ${stack}`);
    if (p.docs?.length) bits.push(`docs: ${p.docs.join(", ")}`);
    if (fs.existsSync(path.join(p.path, "graphify-out", "graph.json"))) bits.push("code graph ready (graphify query)");
    if (fs.existsSync(path.join(p.path, ".claude"))) bits.push("its own rules and skills in .claude load with it");
    lines.push(`- ${bits.join("; ")}`);
    if (lines.length >= 10) break;
  }
  return lines.length ? `His projects:\n${lines.join("\n")}` : "";
});

registerContext("ops", () => {
  const biz = path.join(paths.home, "business");
  const files = ["BUSINESS.md", "vendors.md"].filter((f) => fs.existsSync(path.join(biz, f)));
  return [
    files.length ? `Budget, volumes and vendors: ${files.map((f) => tildify(path.join(biz, f))).join(", ")} (read them before any money decision).` : "",
    `Companies: ${companies().map((c) => `${c.name} (${c.what ?? ""})`).join("; ")}.`,
    "Kanha holds the bookings, rates and guests for the properties on it (White Mountain Cottages is live); TruckDay holds the stores' receiving and invoices.",
  ]
    .filter(Boolean)
    .join("\n");
});
