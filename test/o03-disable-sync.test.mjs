import test from "node:test";
import assert from "node:assert/strict";
import { createClientEnv } from "./helpers/client-env.mjs";

const DISABLED_KEY = "dsh.sidebar-organizer.disabled";
const CUSTOMIZED_KEY = "dsh.sidebar-organizer.customized.v1";

function boot(seed) {
  const runtime = {
    started: 0,
    stopped: 0,
    start() {
      this.started += 1;
    },
    stop() {
      this.stopped += 1;
    },
    pass() {},
    refresh() {},
  };
  const cleanups = [];
  const env = createClientEnv({
    modules: ["constants.js", "storage.js", "sync.js", "plugin.js"],
    seed,
    globals: {
      CSS: "",
      createMenuEntry: () => null,
      createSettingsPage: () => null,
      createSettingsNavIcon: () => null,
      createRuntime: () => runtime,
    },
  });
  env.dso.apply({
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    effect: (fn) => cleanups.push(fn()),
    slots: undefined,
  });
  return { env, runtime };
}

test("O-03: disable() stops pending pushes and wake pulls", async () => {
  const { env, runtime } = boot({ [CUSTOMIZED_KEY]: "1" });
  env.setFetchHandler(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, updatedAt: 0, layout: null }),
  }));
  env.advance(20);
  await env.flush();
  assert.equal(env.fetchCalls.length, 1, "the first pull did not run");
  env.takeFetchCalls();

  env.sandbox.__dshSidebarOrganizer.disable();
  assert.equal(runtime.stopped, 1, "disable() did not stop the runtime");
  env.advance(5000);
  await env.flush();
  assert.equal(env.fetchCalls.length, 0, "disabled plugin kept pushing or pulling");
  assert.equal(env.listenerCount("window", "focus"), 0, "wake listener survived disable()");
});

test("O-03: a window that boots disabled does not sync at all", async () => {
  const { env } = boot({ [DISABLED_KEY]: "1" });
  env.advance(1000);
  await env.flush();
  assert.equal(env.fetchCalls.length, 0, "a disabled plugin pulled the host layout");
});

function resumeSharing(firstRead, layout) {
  const { env } = boot({ "dsh.sidebar-organizer.cross-window.v1": "0" });
  env.dso.writeScope("sidebar", { order: ["private"], hidden: [] }, { user: true });
  let first = true;
  env.setFetchHandler(async ({ init }) => {
    if (init.method === "POST") return { ok: true, json: async () => ({ ok: true, updatedAt: 100 }) };
    if (first) {
      first = false;
      return firstRead;
    }
    return { ok: true, json: async () => ({ ok: true, updatedAt: layout ? 100 : 0, layout }) };
  });
  env.dso.setCrossWindowEnabled(true);
  return env;
}

test("O-03: re-enabling sharing waits for a successful read before publishing private edits", async () => {
  const env = resumeSharing({ ok: false, status: 503 }, {
    version: 4,
    scopes: { sidebar: { order: ["shared"], hidden: [] } },
    aliases: { sidebar: { label: "shared" } },
  });
  await env.flush();
  env.advance(1000);
  await env.flush();
  env.advance(500);
  await env.flush();

  assert.deepEqual(env.fetchCalls.map((call) => call.init.method), ["GET", "GET"]);
  assert.deepEqual(Array.from(env.dso.readScope("sidebar").order), ["shared"]);
  assert.equal(env.dso.readAliases("sidebar").label, "shared");
});

test("O-03: a missing layout field is not permission to publish; an explicit null on retry is", async () => {
  const env = resumeSharing({ ok: true, json: async () => ({ ok: true, updatedAt: 0 }) }, null);
  await env.flush();
  env.advance(1000);
  await env.flush();
  assert.deepEqual(env.fetchCalls.map((call) => call.init.method), ["GET", "GET"]);
  env.advance(500);
  await env.flush();
  const posts = env.fetchCalls.filter((call) => call.init.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].init.body).layout.scopes.sidebar.order, ["private"]);
});

test("O-03: an existing layout with no rows does not authorize an upload on resume", async () => {
  const layout = { version: 4, scopes: {} };
  const env = resumeSharing({ ok: true, json: async () => ({ ok: true, updatedAt: 100, layout }) });
  await env.flush();
  env.advance(500);
  await env.flush();

  assert.deepEqual(env.fetchCalls.map((call) => call.init.method), ["GET"]);
});

test("O-03: switching sharing off again cancels the retry and any pending boot read", async () => {
  const { env } = boot({ [CUSTOMIZED_KEY]: "1" });
  env.setFetchHandler(async () => ({ ok: false, status: 503 }));
  env.dso.setCrossWindowEnabled(false);
  env.dso.setCrossWindowEnabled(true);
  env.advance(20);
  await env.flush();
  env.dso.setCrossWindowEnabled(false);

  assert.equal(env.clock.pending(), 0);
  assert.deepEqual(env.fetchCalls.map((call) => call.init.method), ["GET"]);
});

test("O-03: editing after re-enabling sharing supersedes the outstanding read", async () => {
  const layout = { version: 4, scopes: { sidebar: { order: ["shared"], hidden: [] } } };
  const env = resumeSharing({ ok: true, json: async () => ({ ok: true, updatedAt: 100, layout }) });
  env.dso.writeScope("sidebar", { order: ["edited"], hidden: [] }, { user: true });
  await env.flush();
  env.advance(500);
  await env.flush();

  assert.deepEqual(Array.from(env.dso.readScope("sidebar").order), ["edited"]);
  assert.deepEqual(env.fetchCalls.map((call) => call.init.method), ["GET", "POST"]);
  assert.deepEqual(JSON.parse(env.fetchCalls[1].init.body).layout.scopes.sidebar.order, ["edited"]);
});
