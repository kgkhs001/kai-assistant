// The morning brief: Kairo speaks up before being asked. Runs at 7:00 via launchd (`jarvis brief`).
// It's one of the scheduled routines; see routines.ts.

import { runRoutine } from "./routines.js";

export async function runBrief(): Promise<string> {
  return runRoutine("morning");
}
