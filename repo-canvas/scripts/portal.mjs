import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

const host = process.env.REPO_CANVAS_PORTAL_HOST || "127.0.0.1";
const port = Number(process.env.REPO_CANVAS_PORTAL_PORT || 4173);
const manifestFile = process.env.REPO_CANVAS_PORTAL_MANIFEST || "";
const projectsRoot = canonicalDirectory(process.env.REPO_CANVAS_PROJECTS_ROOT || "", "REPO_CANVAS_PROJECTS_ROOT");
const canvasCli = canonicalFile(process.env.REPO_CANVAS_PORTAL_CLI || "", "REPO_CANVAS_PORTAL_CLI");
const apiToken = process.env.REPO_CANVAS_API_TOKEN || "";
const trustedOrigin = process.env.REPO_CANVAS_TRUSTED_ORIGIN || "";
const maxActive = Number(process.env.REPO_CANVAS_PORTAL_MAX_ACTIVE || 3);
const idleMs = Number(process.env.REPO_CANVAS_PORTAL_IDLE_MS || 20 * 60_000);
const stateFile = portalStateFile(process.env.REPO_CANVAS_PORTAL_STATE || path.join(path.dirname(manifestFile), "portal-state.json"));
const generationStateFile = portalStateFile(process.env.REPO_CANVAS_PORTAL_GENERATION_STATE || path.join(path.dirname(stateFile), "generation-queue.json"));
const generationPinMs = 35 * 60_000;

if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") throw new Error("Repo Canvas portal only binds to loopback");
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("REPO_CANVAS_PORTAL_PORT must be a valid TCP port");
if (!/^[A-Za-z0-9_-]{43}$/.test(apiToken)) throw new Error("REPO_CANVAS_API_TOKEN must be a 32-byte base64url token");
if (!/^https:\/\/[^/]+$/.test(trustedOrigin)) throw new Error("REPO_CANVAS_TRUSTED_ORIGIN must be an HTTPS origin");
if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > 20) throw new Error("REPO_CANVAS_PORTAL_MAX_ACTIVE must be between 1 and 20");
if (!Number.isFinite(idleMs) || idleMs < 60_000) throw new Error("REPO_CANVAS_PORTAL_IDLE_MS must be at least one minute");

const projects = readProjects(manifestFile);
const projectStates = readProjectStates();
const active = new Map();
const starting = new Map();
const generatedCache = new Map();
const generation = readGenerationState();
let generationLoop = null;

function canonicalDirectory(value, label) {
  if (!value) throw new Error(`${label} is required`);
  const resolved = fs.realpathSync(value);
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`${label} must be a directory`);
  return resolved;
}

function canonicalFile(value, label) {
  if (!value) throw new Error(`${label} is required`);
  const resolved = fs.realpathSync(value);
  if (!fs.statSync(resolved).isFile()) throw new Error(`${label} must be a file`);
  return resolved;
}

function portalStateFile(value) {
  if (!value) throw new Error("REPO_CANVAS_PORTAL_STATE is required");
  const resolved = path.resolve(value);
  const directory = fs.realpathSync(path.dirname(resolved));
  if (!fs.statSync(directory).isDirectory()) throw new Error("REPO_CANVAS_PORTAL_STATE parent must be a directory");
  return path.join(directory, path.basename(resolved));
}

function inside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function readProjects(file) {
  const parsed = JSON.parse(fs.readFileSync(canonicalFile(file, "REPO_CANVAS_PORTAL_MANIFEST"), "utf8"));
  if (!Array.isArray(parsed.projects) || !parsed.projects.length) throw new Error("Portal manifest must contain projects");
  const result = new Map();
  for (const raw of parsed.projects) {
    const slug = String(raw.slug || "");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(slug) || result.has(slug)) {
      throw new Error(`Invalid or duplicate project slug: ${slug}`);
    }
    const root = canonicalDirectory(String(raw.root || ""), `Project root for ${slug}`);
    if (!inside(projectsRoot, root)) throw new Error(`Project root escapes REPO_CANVAS_PROJECTS_ROOT: ${slug}`);
    result.set(slug, {
      slug,
      name: String(raw.name || slug).slice(0, 120),
      description: String(raw.description || "").slice(0, 500),
      source: String(raw.source || "project").slice(0, 40),
      private: Boolean(raw.private),
      archived: Boolean(raw.archived),
      dataDirectory: path.resolve(String(raw.dataDirectory || path.join(root, ".repo-canvas"))),
      root,
    });
  }
  return result;
}

function readProjectStates() {
  if (!fs.existsSync(stateFile)) return new Map();
  const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Portal state must be a JSON object");
  const result = new Map();
  for (const [slug, status] of Object.entries(parsed)) {
    if (!projects.has(slug) || (status !== "hidden" && status !== "removed")) continue;
    result.set(slug, status);
  }
  return result;
}

function projectStatus(slug) {
  return projectStates.get(slug) || "visible";
}

function saveProjectStates() {
  const sorted = Object.fromEntries([...projectStates].sort(([left], [right]) => left.localeCompare(right)));
  atomicWriteJson(stateFile, sorted);
}

function atomicWriteJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

function readGenerationState() {
  let parsed = {};
  try { parsed = JSON.parse(fs.readFileSync(generationStateFile, "utf8")); } catch {}
  const pending = [...new Set([parsed.current?.slug, ...(Array.isArray(parsed.pending) ? parsed.pending : [])]
    .filter((slug) => projects.has(slug)))];
  const results = new Map(Object.entries(parsed.results || {}).filter(([slug, result]) =>
    projects.has(slug) && (result?.status === "done" || result?.status === "failed")));
  return { current: null, pending, results };
}

function saveGenerationState() {
  atomicWriteJson(generationStateFile, {
    current: generation.current,
    pending: generation.pending,
    results: Object.fromEntries([...generation.results].sort(([left], [right]) => left.localeCompare(right))),
  });
}

function hasArchitectMap(project) {
  if (generatedCache.has(project.slug)) return generatedCache.get(project.slug);
  let found = false;
  try {
    found = fs.readFileSync(path.join(project.dataDirectory, "events.jsonl"), "utf8")
      .split(/\r?\n/)
      .some((line) => line.includes('"actor":"architect"') && line.includes('"type":"area.upsert"'));
  } catch {}
  generatedCache.set(project.slug, found);
  return found;
}

function generationStatus(slug) {
  if (generation.current?.slug === slug) return "running";
  if (generation.pending.includes(slug)) return "queued";
  const result = generation.results.get(slug);
  if (result?.status === "failed") return "failed";
  return result?.status === "done" || hasArchitectMap(projects.get(slug)) ? "ready" : "draft";
}

function publicGenerationState() {
  const items = [...projects.values()].map((project) => ({
    slug: project.slug,
    name: project.name,
    ...(generation.results.get(project.slug) || {}),
    status: generationStatus(project.slug),
  }));
  return {
    current: generation.current,
    pending: generation.pending,
    totals: Object.fromEntries(["draft", "queued", "running", "ready", "failed"].map((status) =>
      [status, items.filter((item) => item.status === status).length])),
    items,
  };
}

function queuedArchitectState(slug) {
  const status = generationStatus(slug);
  const result = generation.results.get(slug) || {};
  if (status === "queued") return {
    status: "running", running: true, stage: "queued", message: `В очереди: позиция ${generation.pending.indexOf(slug) + 1}`,
    startedAt: null, finishedAt: null, elapsedMs: 0, result: null, error: null,
  };
  if (status === "running") return {
    status: "running", running: true, stage: "starting", message: "Запускаем Architect",
    startedAt: generation.current?.startedAt || null, finishedAt: null,
    elapsedMs: generation.current?.startedAt ? Date.now() - Date.parse(generation.current.startedAt) : 0,
    result: null, error: null,
  };
  if (result.status === "done") return { status: "done", running: false, stage: "done", message: "Карта готова", error: null, ...result };
  if (result.status === "failed") return { status: "failed", running: false, stage: "failed", message: "Генерация не завершена", result: null, ...result };
  return null;
}

function escapeHtml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

function portalHtml() {
  const counts = { visible: 0, hidden: 0, removed: 0 };
  const cards = [...projects.values()].map((project) => {
    const status = projectStatus(project.slug);
    const mapStatus = generationStatus(project.slug);
    const mapLabels = { draft: "Черновая карта", queued: "В очереди", running: "Генерируется", ready: "Карта готова", failed: "Ошибка генерации" };
    const mapAction = mapStatus === "queued" ? ["cancel", "Убрать из очереди"]
      : mapStatus === "failed" ? ["retry", "Повторить"]
        : mapStatus === "draft" ? ["enqueue", "Сгенерировать"] : null;
    counts[status] += 1;
    const actions = status === "visible"
      ? '<button data-status="hidden">Скрыть</button><button class="remove" data-status="removed">Убрать</button>'
      : status === "hidden"
        ? '<button data-status="visible">Вернуть</button><button class="remove" data-status="removed">Убрать</button>'
        : '<button data-status="visible">Восстановить</button>';
    return `
    <article class="project-card${project.archived ? " archived" : ""}" data-slug="${project.slug}" data-status="${status}" data-search="${escapeHtml(`${project.name} ${project.description} ${project.source}`.toLowerCase())}"${status === "visible" ? "" : " hidden"}>
      <a class="project" href="/projects/${project.slug}/">
        <span class="badges"><b>${escapeHtml(project.source)}</b>${project.private ? "<i>private</i>" : ""}${project.archived ? "<i>archive</i>" : ""}</span>
        <strong>${escapeHtml(project.name)}</strong>
        <small>${escapeHtml(project.description || "Описание пока не добавлено")}</small>
      </a>
      <div class="map-state" data-map-status="${mapStatus}"><span>${mapLabels[mapStatus]}</span><button data-generation-action="${mapAction?.[0] || ""}"${mapAction ? "" : " hidden"}>${mapAction?.[1] || ""}</button></div>
      <div class="project-actions">${actions}</div>
    </article>`;
  }).join("");
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Repo Canvas — проекты</title><style>
:root{font-family:Inter,system-ui,sans-serif;color:#302820;background:#fff8f1}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(circle at 15% 0,#ffe7d2,transparent 32%),#fff8f1}main{max-width:1180px;margin:auto;padding:54px 24px}header{display:flex;justify-content:space-between;align-items:end;gap:20px;margin-bottom:20px}h1{font-size:38px;margin:0 0 8px}p{margin:0;color:#806f61}button,input{font:inherit}input{width:min(360px,100%);border:1px solid #ead8c7;border-radius:15px;padding:13px 16px;background:#fff}.generation-panel{display:flex;align-items:center;justify-content:space-between;gap:18px;margin:0 0 16px;padding:16px 18px;border:1px solid #ead8c7;border-radius:18px;background:#fffdfa}.generation-panel strong,.generation-panel small{display:block}.generation-panel small{margin-top:5px;color:#806f61}.generation-panel button,.tabs button,.project-actions button,.map-state button{border:1px solid #ead8c7;border-radius:12px;background:#fffdfa;padding:9px 12px;color:#65584e;font:700 11px system-ui;cursor:pointer}.generation-panel button{background:#3b332d;color:#fff}.generation-panel button:disabled{opacity:.5;cursor:wait}.tabs{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 24px}.tabs button.is-active{border-color:#efb785;background:#ffead8;color:#9c5727}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:14px}.project-card{display:grid;grid-template-rows:1fr auto auto;min-height:196px;border:1px solid #ead8c7;border-radius:22px;background:#fffdfa;box-shadow:0 12px 32px #80552a0d;overflow:hidden;transition:.18s}.project-card:hover{transform:translateY(-3px);border-color:#efb785;box-shadow:0 17px 38px #80552a18}.project-card[hidden]{display:none}.project-card[data-status="removed"] .project{pointer-events:none}.project{padding:20px;color:inherit;text-decoration:none}.project strong,.project small{display:block}.project strong{font-size:18px;margin:22px 0 9px}.project small{color:#847568;line-height:1.4}.map-state{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 14px 10px;color:#806f61;font-size:11px}.map-state[data-map-status="running"] span{color:#a35d2b;font-weight:700}.map-state[data-map-status="ready"] span{color:#46715b}.map-state[data-map-status="failed"] span{color:#a04b43}.map-state button{padding:6px 9px;font-size:9px}.project-actions{display:flex;justify-content:flex-end;gap:7px;padding:0 14px 14px}.project-actions button{padding:7px 10px;font-size:10px}.project-actions .remove{color:#a04b43}.project-actions button:disabled,.map-state button:disabled{cursor:wait;opacity:.55}.badges{display:flex;gap:6px}.badges b,.badges i{font:700 9px ui-monospace,monospace;text-transform:uppercase;letter-spacing:.08em;padding:5px 7px;border-radius:8px;background:#ffead8;color:#a35d2b}.badges i{background:#eee8e2;color:#7a6e65}.archived{opacity:.58}.empty{display:none;color:#806f61;padding:30px 0}@media(max-width:680px){main{padding:28px 16px}header,.generation-panel{align-items:stretch;flex-direction:column}h1{font-size:30px}input{width:100%}}
</style></head><body><main><header><div><h1>Все проекты</h1><p>${counts.visible} видимых · скрытие и удаление обратимы</p></div><input id="search" type="search" placeholder="Найти проект…" autocomplete="off"></header><section class="generation-panel"><div><strong id="generationTitle">Проверяем карты…</strong><small id="generationDetail">Очередь работает по одному проекту и продолжится после перезапуска</small></div><button id="enqueueAll" type="button">Сгенерировать оставшиеся</button></section><nav class="tabs" aria-label="Состояние проектов"><button class="is-active" data-filter="visible">Активные (${counts.visible})</button><button data-filter="hidden">Скрытые (${counts.hidden})</button><button data-filter="removed">Удалённые (${counts.removed})</button></nav><section class="grid">${cards}</section><div class="empty">В этом разделе ничего нет</div></main>
<script>
const key="repo-canvas.api-token",params=new URLSearchParams(location.hash.slice(1)),fromHash=params.get("token");
if(fromHash){localStorage.setItem(key,fromHash);history.replaceState(null,"",location.pathname+location.search)}
const token=fromHash||localStorage.getItem(key)||"";
for(const link of document.querySelectorAll("a.project")){if(token)link.href+="#token="+encodeURIComponent(token)}
const search=document.querySelector("#search"),cards=[...document.querySelectorAll(".project-card")],empty=document.querySelector(".empty"),tabs=[...document.querySelectorAll(".tabs button")];let filter="visible";
function render(){const q=search.value.trim().toLowerCase();let shown=0;for(const card of cards){const visible=card.dataset.status===filter&&(!q||card.dataset.search.includes(q));card.hidden=!visible;shown+=visible}empty.style.display=shown?"none":"block"}
search.addEventListener("input",render);
for(const tab of tabs)tab.addEventListener("click",()=>{filter=tab.dataset.filter;for(const item of tabs)item.classList.toggle("is-active",item===tab);render()});
for(const button of document.querySelectorAll(".project-actions button"))button.addEventListener("click",async()=>{button.disabled=true;try{const card=button.closest(".project-card"),response=await fetch("/api/projects/"+encodeURIComponent(card.dataset.slug)+"/status",{method:"POST",headers:{"Content-Type":"application/json","X-Repo-Canvas-Token":token},body:JSON.stringify({status:button.dataset.status})});const body=await response.json();if(!response.ok)throw new Error(body.error||"Не удалось изменить проект");location.reload()}catch(error){alert(error.message);button.disabled=false}});
const generationTitle=document.querySelector("#generationTitle"),generationDetail=document.querySelector("#generationDetail"),enqueueAll=document.querySelector("#enqueueAll");let generationTimer;
function renderGeneration(state){const labels={draft:"Черновая карта",queued:"В очереди",running:"Генерируется",ready:"Карта готова",failed:"Ошибка генерации"},actions={draft:["enqueue","Сгенерировать"],queued:["cancel","Убрать из очереди"],failed:["retry","Повторить"]},bySlug=new Map(state.items.map(item=>[item.slug,item]));for(const card of cards){const item=bySlug.get(card.dataset.slug),box=card.querySelector(".map-state"),button=box.querySelector("button");if(!item)continue;box.dataset.mapStatus=item.status;box.querySelector("span").textContent=labels[item.status];box.title=item.error||"";const action=actions[item.status];button.hidden=!action;button.disabled=false;if(action){button.dataset.generationAction=action[0];button.textContent=action[1]}}const waiting=state.totals.queued+(state.totals.running||0);if(state.current){const seconds=Math.max(0,Math.floor((Date.now()-Date.parse(state.current.startedAt))/1000));generationTitle.textContent="Сейчас: "+state.current.name;generationDetail.textContent="Прошло "+Math.floor(seconds/60)+" мин "+String(seconds%60).padStart(2,"0")+" сек · затем ещё "+state.totals.queued}else{generationTitle.textContent=waiting?"Очередь готовится":"Готово карт: "+state.totals.ready;generationDetail.textContent=state.totals.failed?"Ошибок: "+state.totals.failed+" · можно повторить":"Осталось черновиков: "+state.totals.draft}enqueueAll.disabled=state.totals.draft+state.totals.failed===0;clearTimeout(generationTimer);generationTimer=setTimeout(refreshGeneration,waiting?2000:30000)}
async function generationAction(action,slug){const response=await fetch("/api/generation",{method:"POST",headers:{"Content-Type":"application/json","X-Repo-Canvas-Token":token},body:JSON.stringify({action,slug})}),body=await response.json();if(!response.ok)throw new Error(body.error||"Не удалось изменить очередь");renderGeneration(body)}
async function refreshGeneration(){try{const response=await fetch("/api/generation?t="+Date.now(),{cache:"no-store"});renderGeneration(await response.json())}catch{clearTimeout(generationTimer);generationTimer=setTimeout(refreshGeneration,5000)}}
for(const button of document.querySelectorAll(".map-state button"))button.addEventListener("click",async()=>{button.disabled=true;try{await generationAction(button.dataset.generationAction,button.closest(".project-card").dataset.slug)}catch(error){alert(error.message);button.disabled=false}});
enqueueAll.addEventListener("click",async()=>{enqueueAll.disabled=true;try{await generationAction("enqueue-all")}catch(error){alert(error.message);enqueueAll.disabled=false}});refreshGeneration();
</script></body></html>`;
}

function send(response, status, body, type = "text/plain; charset=utf-8", headers = {}) {
  const content = Buffer.from(body);
  response.writeHead(status, { "Content-Type": type, "Content-Length": content.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  response.end(content);
}

function sendJson(response, status, value) {
  send(response, status, JSON.stringify(value), "application/json; charset=utf-8");
}

function guardPortalMutation(request) {
  const supplied = request.headers["x-repo-canvas-token"];
  const expectedBuffer = Buffer.from(apiToken);
  const suppliedBuffer = Buffer.from(typeof supplied === "string" ? supplied : "");
  if (expectedBuffer.length !== suppliedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
    throw Object.assign(new Error("Repo Canvas API token is invalid"), { statusCode: 401 });
  }
  if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
    throw Object.assign(new Error("Content-Type must be application/json"), { statusCode: 415 });
  }
  if (request.headers["sec-fetch-site"] === "cross-site" || (request.headers.origin && request.headers.origin !== trustedOrigin)) {
    throw Object.assign(new Error("Cross-site requests are not allowed"), { statusCode: 403 });
  }
}

async function readJson(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > 4_096) throw Object.assign(new Error("Request body is too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON"), { statusCode: 400 });
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const selected = socket.address().port;
      socket.close(() => resolve(selected));
    });
  });
}

function probe(project, childPort) {
  return new Promise((resolve) => {
    const request = http.get({
      host: "127.0.0.1",
      port: childPort,
      path: `/projects/${project.slug}/api/health`,
      headers: { "X-Repo-Canvas-Token": apiToken },
      timeout: 500,
    }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode === 200));
    });
    request.once("timeout", () => { request.destroy(); resolve(false); });
    request.once("error", () => resolve(false));
  });
}

async function waitUntilReady(project, entry) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (entry.child.exitCode !== null) throw new Error("Canvas process exited during startup");
    if (await probe(project, entry.port)) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error("Canvas process did not become ready");
}

function stopEntry(slug, entry) {
  if (active.get(slug) === entry) active.delete(slug);
  if (entry.child.exitCode === null) entry.child.kill("SIGTERM");
}

function trimActive() {
  const candidates = [...active.entries()]
    .filter(([, entry]) => entry.requests === 0 && entry.pinnedUntil <= Date.now())
    .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  while (active.size >= maxActive && candidates.length) {
    const [slug, entry] = candidates.shift();
    stopEntry(slug, entry);
  }
}

async function startProject(project) {
  const existing = active.get(project.slug);
  if (existing) return existing;
  if (starting.has(project.slug)) return starting.get(project.slug);
  const pending = (async () => {
    trimActive();
    const childPort = await freePort();
    const child = spawn(process.execPath, [canvasCli, "start", "--no-open", "--root", project.root, "--port", String(childPort)], {
      cwd: project.root,
      env: {
        ...process.env,
        NODE_ENV: "production",
        CANVAS_HOST: "127.0.0.1",
        CANVAS_PORT: String(childPort),
        REPO_CANVAS_API_TOKEN: apiToken,
        REPO_CANVAS_AUTO_OPEN: "0",
        REPO_CANVAS_BASE_PATH: `/projects/${project.slug}`,
        REPO_CANVAS_DATA_DIR: project.dataDirectory,
        REPO_CANVAS_ROOT: project.root,
        REPO_CANVAS_TRUSTED_ORIGIN: trustedOrigin,
      },
      stdio: "ignore",
      windowsHide: true,
    });
    const entry = { child, port: childPort, lastUsed: Date.now(), requests: 0, pinnedUntil: 0 };
    active.set(project.slug, entry);
    child.once("exit", () => { if (active.get(project.slug) === entry) active.delete(project.slug); });
    try {
      await waitUntilReady(project, entry);
      return entry;
    } catch (error) {
      stopEntry(project.slug, entry);
      throw error;
    }
  })();
  starting.set(project.slug, pending);
  try { return await pending; }
  finally { starting.delete(project.slug); }
}

function childJson(project, entry, method, suffix, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const request = http.request({
      host: "127.0.0.1",
      port: entry.port,
      method,
      path: `/projects/${project.slug}${suffix}`,
      headers: {
        "X-Repo-Canvas-Token": apiToken,
        ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
      },
      timeout: 15_000,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.once("end", () => {
        let value = {};
        try { value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
        resolve({ statusCode: response.statusCode || 500, value });
      });
    });
    request.once("timeout", () => request.destroy(new Error("Project Canvas request timed out")));
    request.once("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

async function generateProject(project) {
  const entry = await startProject(project);
  entry.pinnedUntil = Date.now() + generationPinMs;
  try {
    const started = await childJson(project, entry, "POST", "/api/architect/refresh", {});
    if (started.statusCode >= 400) throw new Error(started.value.error || `Architect start returned HTTP ${started.statusCode}`);
    const deadline = Date.now() + generationPinMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const response = await childJson(project, entry, "GET", "/api/architect/status");
      if (response.statusCode >= 400) throw new Error(response.value.error || `Architect status returned HTTP ${response.statusCode}`);
      if (response.value.status === "done") return response.value;
      if (response.value.status === "failed") throw new Error(response.value.error || "Architect failed");
    }
    throw new Error("Generation exceeded the 35 minute limit");
  } finally {
    entry.pinnedUntil = 0;
    stopEntry(project.slug, entry);
  }
}

function enqueueProject(slug) {
  if (!projects.has(slug) || projectStatus(slug) === "removed") return false;
  if (generation.current?.slug === slug || generation.pending.includes(slug)) return false;
  generation.results.delete(slug);
  generation.pending.push(slug);
  return true;
}

function runGenerationQueue() {
  if (generationLoop || !generation.pending.length) return generationLoop;
  generationLoop = (async () => {
    while (generation.pending.length) {
      const slug = generation.pending.shift();
      const project = projects.get(slug);
      if (!project || projectStatus(slug) === "removed") { saveGenerationState(); continue; }
      generation.current = { slug, name: project.name, startedAt: new Date().toISOString() };
      saveGenerationState();
      try {
        const state = await generateProject(project);
        generatedCache.set(slug, true);
        generation.results.set(slug, {
          status: "done",
          finishedAt: new Date().toISOString(),
          elapsedMs: state.elapsedMs || null,
          result: state.result || null,
        });
      } catch (error) {
        generation.results.set(slug, {
          status: "failed",
          finishedAt: new Date().toISOString(),
          error: String(error?.message || error).slice(0, 500),
        });
      } finally {
        generation.current = null;
        saveGenerationState();
      }
    }
  })().finally(() => { generationLoop = null; });
  return generationLoop;
}

function proxy(request, response, entry) {
  entry.requests += 1;
  entry.lastUsed = Date.now();
  if (request.method === "POST" && /\/api\/architect\/refresh(?:\?|$)/.test(request.url || "")) {
    entry.pinnedUntil = Date.now() + generationPinMs;
  }
  const originalHost = String(request.headers.host || "");
  const headers = { ...request.headers };
  if (/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(originalHost)) headers.host = `127.0.0.1:${entry.port}`;
  const upstream = http.request({ host: "127.0.0.1", port: entry.port, method: request.method, path: request.url, headers }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  const finished = () => { entry.requests = Math.max(0, entry.requests - 1); entry.lastUsed = Date.now(); };
  response.once("close", finished);
  upstream.once("error", (error) => {
    if (!response.headersSent) send(response, 502, `Project Canvas unavailable: ${error.message}`);
    else response.destroy(error);
  });
  request.pipe(upstream);
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", `http://${host}:${port}`);
    if (url.pathname === "/api/generation" && request.method === "GET") {
      sendJson(response, 200, publicGenerationState());
      return;
    }
    if (url.pathname === "/api/generation" && request.method === "POST") {
      guardPortalMutation(request);
      const body = await readJson(request);
      const action = String(body.action || "");
      let changed = 0;
      if (action === "enqueue-all") {
        for (const project of projects.values()) {
          if (generationStatus(project.slug) !== "ready" && enqueueProject(project.slug)) changed += 1;
        }
      } else if (action === "enqueue" || action === "retry") {
        const slug = String(body.slug || "");
        if (!projects.has(slug)) throw Object.assign(new Error("Project not found"), { statusCode: 404 });
        changed = Number(enqueueProject(slug));
      } else if (action === "cancel") {
        const slug = String(body.slug || "");
        const before = generation.pending.length;
        generation.pending = generation.pending.filter((item) => item !== slug);
        changed = before - generation.pending.length;
      } else {
        throw Object.assign(new Error("Unknown generation action"), { statusCode: 400 });
      }
      saveGenerationState();
      runGenerationQueue();
      sendJson(response, 202, { ok: true, changed, ...publicGenerationState() });
      return;
    }
    const statusMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/status$/);
    if (statusMatch && request.method === "POST") {
      guardPortalMutation(request);
      const project = projects.get(statusMatch[1]);
      if (!project) throw Object.assign(new Error("Project not found"), { statusCode: 404 });
      const { status } = await readJson(request);
      if (!new Set(["visible", "hidden", "removed"]).has(status)) {
        throw Object.assign(new Error("Project status must be visible, hidden or removed"), { statusCode: 400 });
      }
      if (status === "visible") projectStates.delete(project.slug);
      else projectStates.set(project.slug, status);
      saveProjectStates();
      if (status === "removed") {
        generation.pending = generation.pending.filter((slug) => slug !== project.slug);
        generation.results.delete(project.slug);
        saveGenerationState();
        if (active.has(project.slug)) stopEntry(project.slug, active.get(project.slug));
      }
      sendJson(response, 200, { ok: true, slug: project.slug, status });
      return;
    }
    if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
      const html = portalHtml();
      send(response, 200, request.method === "HEAD" ? "" : html, "text/html; charset=utf-8");
      return;
    }
    const match = url.pathname.match(/^\/projects\/([a-z0-9-]+)(\/.*)?$/);
    const project = match ? projects.get(match[1]) : null;
    if (!project || projectStatus(project.slug) === "removed") { send(response, 404, "Project not found"); return; }
    if (!match[2]) {
      response.writeHead(308, { Location: `/projects/${project.slug}/${url.search}` });
      response.end();
      return;
    }
    if (match[2] === "/api/architect/refresh" && request.method === "POST") {
      guardPortalMutation(request);
      await readJson(request);
      const changed = enqueueProject(project.slug);
      saveGenerationState();
      runGenerationQueue();
      sendJson(response, 202, { ok: true, started: changed, ...queuedArchitectState(project.slug) });
      return;
    }
    if (match[2] === "/api/architect/status" && request.method === "GET" && generationStatus(project.slug) !== "running") {
      const state = queuedArchitectState(project.slug);
      if (state) { sendJson(response, 200, state); return; }
    }
    proxy(request, response, await startProject(project));
  } catch (error) {
    if (error.statusCode) sendJson(response, error.statusCode, { ok: false, error: error.message });
    else send(response, 502, `Could not start project Canvas: ${error.message}`);
  }
});

server.listen(port, host, () => {
  console.log(`Repo Canvas portal listening at http://${host}:${port}/ with ${projects.size} projects`);
  runGenerationQueue();
});

const idleTimer = setInterval(() => {
  const cutoff = Date.now() - idleMs;
  for (const [slug, entry] of active) if (entry.requests === 0 && entry.lastUsed < cutoff && entry.pinnedUntil <= Date.now()) stopEntry(slug, entry);
}, Math.min(60_000, idleMs));
idleTimer.unref();

function shutdown() {
  clearInterval(idleTimer);
  for (const [slug, entry] of active) stopEntry(slug, entry);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1_500).unref();
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
