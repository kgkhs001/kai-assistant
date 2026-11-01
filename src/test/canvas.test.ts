import assert from "node:assert/strict";
import { test } from "node:test";
import { CanvasClient, stripHtml } from "../canvas.js";

const soon = new Date(Date.now() + 2 * 86_400_000).toISOString();
const far = new Date(Date.now() + 30 * 86_400_000).toISOString();

const fakeFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const body = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
  if (url.pathname.endsWith("/courses")) {
    assert.equal(url.searchParams.get("enrollment_state"), "active");
    return body([
      { id: 1, name: "Algorithms", course_code: "CS 5084", enrollments: [{ computed_current_score: 93.2, computed_current_grade: "A" }] },
      { id: 2, name: "Systems", course_code: "CS 5010", enrollments: [{}] },
    ]);
  }
  if (url.pathname === "/api/v1/courses/1/assignments") {
    return body([
      { name: "HW3", due_at: soon, points_possible: 100, html_url: "u1", submission: { workflow_state: "unsubmitted" } },
      { name: "Project", due_at: far, points_possible: 200, html_url: "u2", submission: null },
    ]);
  }
  if (url.pathname === "/api/v1/courses/2/assignments") return body([]);
  if (url.pathname.endsWith("/users/self/todo")) {
    return body([{ type: "submitting", context_name: "Algorithms", html_url: "u1", assignment: { name: "HW3", due_at: soon } }]);
  }
  return new Response("nope", { status: 404 });
}) as typeof fetch;

test("courses with grades", async () => {
  const c = new CanvasClient("https://canvas.example.edu", "tok", fakeFetch);
  const courses = await c.courses();
  assert.equal(courses.length, 2);
  assert.equal(courses[0].score, 93.2);
  assert.equal(courses[1].score, null);
});

test("upcoming respects the day window", async () => {
  const c = new CanvasClient("https://canvas.example.edu", "tok", fakeFetch);
  const a = await c.upcoming(7);
  assert.deepEqual(a.map((x) => x.name), ["HW3"]);
  assert.equal(a[0].course, "CS 5084");
  assert.equal(a[0].submitted, false);
  assert.equal((await c.upcoming(60)).length, 2);
});

test("todo and html stripping", async () => {
  const c = new CanvasClient("https://canvas.example.edu", "tok", fakeFetch);
  const t = await c.todo();
  assert.equal(t[0].title, "HW3");
  assert.equal(stripHtml("<p>Hi&nbsp;there<br>Bye</p><script>x</script>"), "Hi there\nBye");
  assert.equal(new CanvasClient("https://x", "", fakeFetch).enabled, false);
});
