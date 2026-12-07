import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { normalizeActivity, upsertWorkoutStatements } from "../lib/workout-write.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

test("ships Workouts, Best lifts, and Trends primary tabs", async () => {
  const [page, calculator] = await Promise.all([
    read("app/page.tsx"),
    read("app/rm/RmCalculator.tsx"),
  ]);

  assert.match(page, /<RepnoteApp \/>/);
  assert.match(page, />Workouts\{draft && <i \/>\}<\/button>/);
  assert.match(page, /<Trophy aria-hidden="true" \/>Best lifts<\/button>/);
  assert.match(page, /<ChartLine aria-hidden="true" \/>Trends<\/button>/);
  assert.match(page, /<TrendsScreen /);
  assert.match(calculator, /export default function RmCalculator/);
  assert.doesNotMatch(page, /Insights|BigThreeInsights|TrendingUp/);
  assert.doesNotMatch(page + calculator, /Guest|guest|isGuest/);
});

test("contains no Guest, CLI, docs, or v1 route trees", async () => {
  await assert.rejects(access(new URL("app/guest", root)));
  await assert.rejects(access(new URL("app/v1", root)));
  await assert.rejects(access(new URL("app/docs", root)));
  await assert.rejects(access(new URL("lib/cli-auth.ts", root)));
  const appRoutes = await readdir(new URL("app/api", root));
  assert.deepEqual(appRoutes.sort(), ["background", "draft", "exercises", "workouts"]);
});

test("uses configurable Cloudflare Access owner authentication", async () => {
  const [auth, wrangler, workouts, exercises, draft, background] = await Promise.all([
    read("lib/owner-auth.ts"),
    read("wrangler.jsonc"),
    read("app/api/workouts/route.ts"),
    read("app/api/exercises/route.ts"),
    read("app/api/draft/route.ts"),
    read("app/api/background/route.ts"),
  ]);

  assert.match(auth, /cf-access-authenticated-user-email/);
  assert.match(auth, /OWNER_EMAIL/);
  assert.match(auth, /OWNER_HOST/);
  assert.match(auth, /isLocalhost && DEV_AUTH_BYPASS === "true"/);
  assert.match(wrangler, /"DEV_AUTH_BYPASS": "false"/);
  assert.match(wrangler, /"binding": "DB"/);
  for (const route of [workouts, exercises, draft, background]) {
    assert.match(route, /isOwnerRequest\(request\)/);
    assert.match(route, /ownerRequired\(\)/);
  }
});

test("ships a sanitized 49-exercise seed and no workouts", async () => {
  const seed = await read("drizzle/0004_seed_exercises.sql");
  const rows = seed.match(/\('exercise-[^\n]+/g) ?? [];
  assert.equal(rows.length, 49);
  for (const name of ["Bench Press", "Squat", "Deadlift", "Pull-Up", "Row", "Panda Pull", "Single-Arm Snatch"]) {
    assert.match(seed, new RegExp(`'${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`));
  }
  assert.equal((seed.match(/, 0, 1, '2026/g) ?? []).length, 5);
  assert.doesNotMatch(seed, /INSERT[^;]+workouts/i);
});

test("replaces the library with the curated exercise set and lets users add exercises", async () => {
  const [migration, page, route, pr] = await Promise.all([
    read("drizzle/0005_replace_exercise_library.sql"),
    read("app/page.tsx"),
    read("app/api/exercises/route.ts"),
    read("lib/pr-highlights.ts"),
  ]);
  const names = ["Bulgarian Split Squat", "Single Leg Deadlift", "Bench Press", "Bicep Curl", "Farmer Squat", "Barbell Squat", "Leg Extension"];
  for (const name of names) assert.match(migration, new RegExp(`SELECT 'exercise-[a-z-]+', 'owner', '${name}'`));
  assert.match(migration, /DELETE FROM `exercises`/);
  assert.doesNotMatch(migration, /DELETE FROM `?(workouts|workout_exercises|workout_sets)`?/i);
  assert.match(page, /Add new exercise/);
  assert.match(page, /onCreate=\{/);
  assert.match(route, /COLLATE NOCASE/);
  assert.match(pr, /WHEN 'Barbell Squat' THEN 'squat'/);
});

test("uses no Durable Objects or other per-request stateful bindings", async () => {
  const [wrangler, worker] = await Promise.all([read("wrangler.jsonc"), read("worker/index.ts")]);
  assert.doesNotMatch(wrangler, /durable_objects|"migrations"\s*:\s*\[/);
  assert.doesNotMatch(worker, /DurableObject/);
});

test("persists drafts in D1 and computes derived data from completed workouts", async () => {
  const [schema, data, writer, pr, page] = await Promise.all([
    read("db/schema.ts"),
    read("lib/repnote-data.ts"),
    read("lib/workout-write.ts"),
    read("lib/pr-highlights.ts"),
    read("app/page.tsx"),
  ]);

  assert.match(schema, /status: text\("status"/);
  assert.match(schema, /draftOfWorkoutId: text\("draft_of_workout_id"\)/);
  assert.match(data, /options\.status \?\? "completed"/);
  assert.match(writer, /w\.status = 'completed'/);
  assert.match(pr, /w\.status = 'completed'/);
  assert.match(page, /fetch\("\/api\/draft"/);
  assert.match(page, /window\.addEventListener\("online", retry\)/);
  assert.doesNotMatch(page, /localStorage\.setItem\("repnote-draft-v1"/);
});

test("stores outdoor climbing styles without grades in the existing workouts table", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const migrations = (await readdir(new URL("drizzle", root))).filter((name) => name.endsWith(".sql")).sort();
    for (const migration of migrations) sqlite.exec(await read(`drizzle/${migration}`));
    const db = { prepare: (sql) => ({ bind: (...values) => () => sqlite.prepare(sql).run(...values) }) };
    const now = "2026-05-20T12:00:00.000Z";
    const payload = { id: "climb", exercises: [], maxAttemptGrade: "5.11D", maxSendGrade: "5.11B" };
    const save = (activity, climbStyle) => {
      for (const run of upsertWorkoutStatements(db, { ...payload, activity, climbStyle }, "completed", now)) run();
      const row = sqlite.prepare("SELECT activity, max_attempt_grade, max_send_grade, climb_style FROM workouts WHERE id = ?").get(payload.id);
      return [normalizeActivity(row.activity), row.max_attempt_grade, row.max_send_grade, row.climb_style];
    };

    assert.deepEqual(save("climbing", "top_rope"), ["climbing", "5.11D", "5.11B", "top_rope"]);
    assert.deepEqual(save("climbing_outdoor", "boulder"), ["climbing_outdoor", null, null, "boulder"]);
    assert.deepEqual(save("climbing_outdoor", "lead"), ["climbing_outdoor", null, null, "lead"]);
    assert.deepEqual(save("climbing_outdoor", "top_rope"), ["climbing_outdoor", null, null, "lead"]);
  } finally {
    sqlite.close();
  }
});

test("contains a complete deployment handoff without embedded credentials", async () => {
  const [guide, readme, wrangler, packageJson] = await Promise.all([
    read("DEPLOYMENT.md"),
    read("README.md"),
    read("wrangler.jsonc"),
    read("package.json"),
  ]);

  for (const topic of [
    "Agent execution protocol and human checkpoints",
    "Acquire or connect a domain",
    "Create the D1 database",
    "Apply migrations and seed exercises",
    "Create the Google OAuth application",
    "Add Google as the Cloudflare Access identity provider",
    "Create the Access application and exact-email policy",
    "Production verification",
    "Final agent handoff checklist",
  ]) assert.match(guide, new RegExp(topic));

  assert.match(guide, /cloudflareaccess\.com\/cdn-cgi\/access\/callback/);
  assert.match(guide, /cf-access-authenticated-user-email/);
  assert.match(guide, /STOP — HUMAN ACTION REQUIRED/);
  assert.match(guide, /STOP — HUMAN APPROVAL REQUIRED/);
  assert.match(guide, /Register a new domain with Cloudflare Registrar/);
  assert.match(guide, /zone status is Active/);
  assert.match(readme, /No personal workout records/);
  assert.doesNotMatch(packageJson, /"jose"/);
  assert.match(wrangler, /workout\.example\.com/);
  assert.match(wrangler, /00000000-0000-0000-0000-000000000000/);
  assert.doesNotMatch(guide + readme + wrangler, /client_secret\s*[:=]\s*[A-Za-z0-9_-]{16,}/i);
});
