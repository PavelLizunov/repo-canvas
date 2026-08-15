import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const portal = path.join(repositoryRoot, "repo-canvas", "scripts", "portal.mjs");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const selected = server.address().port;
      server.close(() => resolve(selected));
    });
  });
}

function request(port, requestPath, options = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: requestPath, method: options.method || "GET", headers: options.headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
    }).once("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}

function waitForOutput(child, pattern) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Portal did not start: ${output}`)), 5_000);
    const inspect = (chunk) => {
      output += chunk;
      if (pattern.test(output)) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on("data", inspect);
    child.stderr.on("data", inspect);
  });
}

function waitForExit(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Portal did not stop")), 5_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

test("portal lists projects and starts a prefixed Canvas only when opened", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "repo-canvas-portal-"));
  const projectsRoot = path.join(fixture, "projects");
  const projectRoot = path.join(projectsRoot, "demo");
  const secondRoot = path.join(projectsRoot, "second");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(secondRoot, { recursive: true });
  const manifest = path.join(fixture, "projects.json");
  const stateFile = path.join(fixture, "portal-state.json");
  const generationStateFile = path.join(fixture, "generation-queue.json");
  const generationLog = path.join(fixture, "generation.log");
  fs.writeFileSync(manifest, JSON.stringify({ projects: [
    { slug: "demo", name: "Demo", description: "Fixture", root: projectRoot },
    { slug: "second", name: "Second", description: "Fixture", root: secondRoot },
  ] }));
  const fakeCli = path.join(fixture, "fake-cli.mjs");
  fs.writeFileSync(fakeCli, `
    import fs from "node:fs";
    import http from "node:http";
    const base = process.env.REPO_CANVAS_BASE_PATH;
    let architect = { status: "idle", elapsedMs: 0 };
    const server = http.createServer((request, response) => {
      if (request.url.startsWith(base + "/api/health")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: true, root: process.env.REPO_CANVAS_ROOT }));
        return;
      }
      if (request.url.startsWith(base + "/api/architect/refresh")) {
        architect = { status: "running", stage: "analyzing", message: "Fixture generation", startedAt: new Date().toISOString(), elapsedMs: 0 };
        fs.appendFileSync(process.env.PORTAL_TEST_GENERATION_LOG, "start " + process.env.REPO_CANVAS_ROOT + "\\n");
        setTimeout(() => {
          architect = { status: "done", stage: "done", message: "Ready", finishedAt: new Date().toISOString(), elapsedMs: 50, result: { areas: 1, entities: 2, relations: 1 } };
          fs.appendFileSync(process.env.PORTAL_TEST_GENERATION_LOG, "done " + process.env.REPO_CANVAS_ROOT + "\\n");
        }, 50);
        response.writeHead(202, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: true, started: true, ...architect }));
        return;
      }
      if (request.url.startsWith(base + "/api/architect/status")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(architect));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ path: request.url, base, root: process.env.REPO_CANVAS_ROOT }));
    });
    server.listen(Number(process.env.CANVAS_PORT), "127.0.0.1");
    process.once("SIGTERM", () => server.close(() => process.exit(0)));
  `);
  const port = await freePort();
  const child = spawn(process.execPath, [portal], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      REPO_CANVAS_PORTAL_PORT: String(port),
      REPO_CANVAS_PORTAL_MANIFEST: manifest,
      REPO_CANVAS_PORTAL_STATE: stateFile,
      REPO_CANVAS_PORTAL_GENERATION_STATE: generationStateFile,
      REPO_CANVAS_PROJECTS_ROOT: projectsRoot,
      REPO_CANVAS_PORTAL_CLI: fakeCli,
      REPO_CANVAS_API_TOKEN: "x".repeat(43),
      REPO_CANVAS_TRUSTED_ORIGIN: "https://canvas.example.ts.net",
      REPO_CANVAS_PORTAL_IDLE_MS: "60000",
      PORTAL_TEST_GENERATION_LOG: generationLog,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForOutput(child, /portal listening/);
    const index = await request(port, "/");
    assert.equal(index.status, 200);
    assert.match(index.text, /Demo/);
    assert.match(index.text, /Активные \(2\)/);
    assert.match(index.text, /Сгенерировать оставшиеся/);

    const mutationHeaders = {
      "Content-Type": "application/json",
      "X-Repo-Canvas-Token": "x".repeat(43),
      Origin: "https://canvas.example.ts.net",
    };
    const unauthorized = await request(port, "/api/projects/demo/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "hidden" }),
    });
    assert.equal(unauthorized.status, 401);

    const hidden = await request(port, "/api/projects/demo/status", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({ status: "hidden" }),
    });
    assert.equal(hidden.status, 200, hidden.text);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")), { demo: "hidden" });
    assert.match((await request(port, "/")).text, /Скрытые \(1\)/);
    assert.equal((await request(port, "/projects/demo/")).status, 200, "hidden projects keep their direct link");

    const removed = await request(port, "/api/projects/demo/status", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({ status: "removed" }),
    });
    assert.equal(removed.status, 200, removed.text);
    assert.equal((await request(port, "/projects/demo/")).status, 404, "removed projects leave the visualization without deleting data");

    const restored = await request(port, "/api/projects/demo/status", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({ status: "visible" }),
    });
    assert.equal(restored.status, 200, restored.text);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")), {});

    const queued = await request(port, "/api/generation", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({ action: "enqueue-all" }),
    });
    assert.equal(queued.status, 202, queued.text);
    const deadline = Date.now() + 7_000;
    let generationStatus;
    do {
      await new Promise((resolve) => setTimeout(resolve, 100));
      generationStatus = JSON.parse((await request(port, "/api/generation")).text);
    } while (generationStatus.totals.ready !== 2 && Date.now() < deadline);
    assert.equal(generationStatus.totals.ready, 2, JSON.stringify(generationStatus));
    const generationLines = fs.readFileSync(generationLog, "utf8").trim().split(/\r?\n/);
    assert.deepEqual(generationLines, [
      `start ${fs.realpathSync(projectRoot)}`,
      `done ${fs.realpathSync(projectRoot)}`,
      `start ${fs.realpathSync(secondRoot)}`,
      `done ${fs.realpathSync(secondRoot)}`,
    ]);
    assert.equal(JSON.parse(fs.readFileSync(generationStateFile, "utf8")).pending.length, 0);

    const intercepted = await request(port, "/projects/demo/api/architect/refresh", {
      method: "POST",
      headers: mutationHeaders,
      body: "{}",
    });
    assert.equal(intercepted.status, 202, intercepted.text);
    assert.equal(JSON.parse(intercepted.text).started, true, "project refresh must enter the shared queue");
    do {
      await new Promise((resolve) => setTimeout(resolve, 100));
      generationStatus = JSON.parse((await request(port, "/api/generation")).text);
    } while (generationStatus.current && Date.now() < deadline + 3_000);
    assert.equal(generationStatus.current, null);

    const redirect = await request(port, "/projects/demo");
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.location, "/projects/demo/");

    const proxied = await request(port, "/projects/demo/hello?x=1");
    assert.equal(proxied.status, 200);
    assert.deepEqual(JSON.parse(proxied.text), {
      path: "/projects/demo/hello?x=1",
      base: "/projects/demo",
      root: fs.realpathSync(projectRoot),
    });
    assert.equal((await request(port, "/projects/missing/")).status, 404);
  } finally {
    if (child.exitCode === null) { child.kill("SIGTERM"); await waitForExit(child); }
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
