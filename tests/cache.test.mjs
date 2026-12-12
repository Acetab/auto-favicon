import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import ts from "typescript";

// Compile the actual plugin in memory. No SiYuan installation, network or workspace writes.
const modules = { siyuan: { Plugin: class {}, showMessage() {} }, "./style.css": {} };
for (const name of ["url-scope", "icon-resolver", "index"]) {
  const source = readFileSync(new URL("../src/" + name + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const load = new Function("exports", "require", outputText);
  load(modules["./" + name] = {}, (id) => modules[id]);
}
const Plugin = modules["./index"].default;
const { scopeForUrl, safePageDiscoveryUrl } = modules["./url-scope"];
const resolver = modules["./icon-resolver"];
const key = "icons.example.com";
const scope = scopeForUrl("https://" + key);
const day = 86400000;
const entry = (domain = key, age = 31) => ({
  domain, url: "/public/auto-favicon/" + domain + ".png", fetchedAt: Date.now() - age * day,
  resolverVersion: 6, source: "root favicon.png",
});
const realIcon = async () => ({ blob: new Blob(["ok"], { type: "image/png" }), source: "page rel=icon" });

function setup(t, links = ["https://" + key]) {
  const plugin = new Plugin();
  const saved = [], requests = [], removed = [], events = [];
  const elements = links.map((href) => ({ dataset: { href } }));
  const sheet = { disabled: false };
  const style = { textContent: "", sheet, remove() {} };
  const env = {
    window: globalThis,
    Element: class {},
    MutationObserver: class {
      constructor(callback) { this.notify = callback; }
      observe(_node, options) { this.options = options; }
      disconnect() {}
    },
    Image: class {
      naturalWidth = 16;
      naturalHeight = 16;
      set src(_) { queueMicrotask(() => this.onload()); }
    },
    document: { getElementById: () => style, querySelectorAll: () => elements },
    getComputedStyle: () => ({ backgroundImage: "none" }),
    fetch: async (path, options) => {
      if (path === "/api/network/forwardProxy") {
        requests.push(JSON.parse(options.body));
        throw new Error("offline");
      }
      if (path === "/api/file/removeFile") {
        removed.push(JSON.parse(options.body).path);
        events.push("remove");
      } else if (path === "/api/file/putFile") events.push("write");
      else throw new Error("unexpected request " + path);
      return { ok: true, json: async () => ({ code: 0 }) };
    },
  };
  t.after(() => plugin.onunload());
  for (const [name, value] of Object.entries(env)) {
    const original = globalThis[name];
    globalThis[name] = value;
    t.after(() => { globalThis[name] = original; });
  }
  t.mock.method(console, "warn", () => {});
  plugin.i18n = {};
  plugin.saveData = async (file, data) => { saved.push([file, structuredClone(data)]); events.push("save"); return { code: 0 }; };
  plugin.isStoredIconUsable = async () => { events.push("verify"); return true; };
  plugin.addToolbar = plugin.addSetting = plugin.startObserver = () => {};
  return { plugin, saved, requests, removed, events, style, elements };
}

test("300 valid icons use bounded verification and repeated rebuilds reuse it", async (t) => {
  const { plugin, saved } = setup(t);
  for (let i = 0; i < 300; i++) {
    const domain = "d" + i + ".com";
    plugin.cache[domain] = entry(domain, 1);
  }
  let active = 0, peak = 0, reads = 0;
  plugin.isStoredIconUsable = async () => {
    reads++;
    peak = Math.max(++active, peak);
    await tick();
    active--;
    return true;
  };
  await plugin.rebuildRules();
  await plugin.rebuildRules();
  assert.equal(reads, 300);
  assert.equal(peak, 6);
  assert.equal(saved.length, 0);
  assert.equal(plugin.iconRules.size, 300);
});

test("offline expiration and manual refresh keep real icons even with monograms enabled", async (t) => {
  const { plugin, saved, requests, removed } = setup(t);
  const old = plugin.cache[key] = entry();
  await plugin.rebuildRules();
  plugin.scanLinks();
  assert.ok(plugin.iconRules.get(key).includes(old.url));
  assert.equal(await plugin.pendingFetches.get(key).promise, false);
  assert.ok(requests.length > 0);
  const n = requests.length;
  plugin.scanLinks();
  assert.equal(requests.length, n);
  assert.equal(await plugin.fetchAndCache(scope, "https://" + key, "manual"), false);
  assert.ok(requests.length > n);
  assert.equal(plugin.cache[key], old);
  assert.equal(removed.length, 0);
  assert.ok(!saved.some(([file]) => file === "favicon-cache.json"));
  plugin.flushRetries();
  await plugin.retrySaveQueue;
  assert.ok(saved.at(-1)[1][key] > 0);
});

test("restart honors cooldown, prunes expired and future timestamps, and still shows stale icons", async (t) => {
  const { plugin, requests } = setup(t);
  plugin.loadData = async (file) => ({
    "favicon-cache.json": { [key]: entry() },
    "favicon-retries.json": { [key]: Date.now(), old: Date.now() - day, future: Date.now() + day },
  })[file] ?? "";
  await plugin.onload();
  plugin.scanLinks();
  assert.deepEqual([...plugin.failedDomains.keys()], [key]);
  assert.ok(plugin.iconRules.has(key));
  assert.equal(requests.length, 0);
});

test("a temporary read error never deletes pinned entries, including during cleanup", async (t) => {
  const { plugin, removed, requests } = setup(t);
  const pin = plugin.cache[key] = { ...entry(), pinned: true };
  plugin.isStoredIconUsable = async () => false;
  await plugin.rebuildRules();
  plugin.scanLinks();
  await plugin.clearCache();
  assert.equal(plugin.cache[key], pin);
  assert.deepEqual(removed, []);
  assert.deepEqual(requests, []);
  plugin.isStoredIconUsable = async () => true;
  await plugin.rebuildRules();
  assert.ok(plugin.iconRules.has(key));
});

test("a successful refresh verifies and saves before deleting the previous icon", async (t) => {
  const { plugin, events, removed } = setup(t);
  const old = plugin.cache[key] = entry();
  t.mock.method(resolver, "resolveBestIcon", realIcon);
  assert.equal(await plugin.fetchAndCache(scope, "https://" + key), true);
  assert.deepEqual(events, ["write", "verify", "save", "remove"]);
  assert.notEqual(plugin.cache[key].url, old.url);
  assert.deepEqual(removed, ["/data" + old.url]);
});

for (const stage of ["verify", "save"]) {
  test("failed " + stage + " discards only the newly written file", async (t) => {
    const { plugin, removed } = setup(t);
    const old = plugin.cache[key] = entry();
    t.mock.method(resolver, "resolveBestIcon", realIcon);
    if (stage === "verify") plugin.isStoredIconUsable = async () => false;
    else plugin.saveData = async () => { throw new Error("disk error"); };
    assert.equal(await plugin.fetchAndCache(scope, "https://" + key), false);
    assert.equal(plugin.cache[key], old);
    assert.equal(removed.length, 1);
    assert.ok(removed[0].includes("-refresh-"));
  });
}

test("a pin wins over a pending automatic refresh", async (t) => {
  const { plugin, removed } = setup(t);
  t.mock.method(resolver, "isDecodableImage", async () => true);
  let finish;
  t.mock.method(resolver, "resolveBestIcon", () => new Promise((resolve) => { finish = resolve; }));
  const pending = plugin.fetchAndCache(scope, "https://" + key);
  await tick();
  assert.ok(await plugin.pinScopedIcon(scope, scope, "https://" + key, (await realIcon()).blob, "custom upload"));
  finish(await realIcon());
  assert.equal(await pending, false);
  assert.equal(plugin.cache[key].pinned, true);
  assert.deepEqual(removed, []);
});

test("paused retrieval retains expired rules and permits explicit refresh", async (t) => {
  const { plugin } = setup(t);
  plugin.settings.pauseAutomaticFetch = true;
  plugin.cache[key] = entry();
  plugin.scanLinks();
  assert.ok(plugin.iconRules.has(key));
  assert.equal(plugin.pendingFetches.size, 0);
  t.mock.method(resolver, "resolveBestIcon", realIcon);
  assert.ok(await plugin.fetchAndCache(scope, "https://" + key, "manual"));
});

test("generated icons retry after 90 days, reusing unchanged files; zero disables time expiry", async (t) => {
  const { plugin, requests, events } = setup(t);
  const old = plugin.cache[key] = { ...entry(), source: "generated monogram" };
  await plugin.rebuildRules();
  plugin.scanLinks();
  assert.equal(plugin.pendingFetches.size, 0);
  old.fetchedAt -= 61 * day;
  plugin.settings.cacheDays = 0;
  assert.ok(plugin.isCacheEntryFresh(old));
  plugin.settings.cacheDays = 30;
  plugin.scanLinks();
  assert.ok(await plugin.pendingFetches.get(key).promise);
  assert.ok(requests.length);
  assert.equal(plugin.cache[key].url, old.url);
  assert.deepEqual(events, ["verify", "save"]);
});

test("bulk expiration coalesces index and style writes, with no per-entry scan", async (t) => {
  const names = Array.from({ length: 100 }, (_, i) => "example" + i + ".com");
  const { plugin, saved, removed } = setup(t, names.map((name) => "https://" + name));
  for (const name of names) plugin.cache[name] = entry(name);
  t.mock.method(resolver, "resolveBestIcon", realIcon);
  const renders = t.mock.method(plugin, "writeRules");
  const scans = t.mock.method(plugin, "scheduleScan");
  plugin.scanLinks();
  const results = await Promise.all([...plugin.pendingFetches.values()].map((p) => p.promise));
  await delay(40);
  assert.equal(results.filter(Boolean).length, 100);
  assert.equal(removed.length, 100);
  assert.ok(saved.length < 10);
  assert.ok(renders.mock.callCount() < 10);
  assert.equal(scans.mock.callCount(), 0);
  assert.equal(Object.keys(saved.at(-1)[1]).length, 100);
  assert.equal(plugin.activeFetches, 0);
  t.diagnostic("100 entries: " + saved.length + " index writes, " + renders.mock.callCount() + " style flushes");
});

test("NoCode refresh retains only the public deployment path by default", async (t) => {
  const { plugin } = setup(t);
  const href = "https://nocode.host/abc123/private?token=secret#ref";
  const site = scopeForUrl(href);
  const cached = { ...entry(site.domain), routeKey: site.routeKey, pathPrefix: site.pathPrefix, targetUrl: "https://nocode.host/" };
  plugin.cache[site.key] = cached;
  const expected = "https://nocode.host/abc123";
  assert.equal(plugin.cachedTarget(site, cached), expected);
  assert.equal(plugin.discoveryTarget(site, href, false), expected);
  assert.equal(plugin.discoveryTarget(site, href, true), expected + "/private");
  assert.equal(safePageDiscoveryUrl("https://user:pass@example.org/path?q=x#ref"), "https://example.org/path");
  let refreshed;
  plugin.refreshDomains = async (targets) => { refreshed = targets.get(site.key).targetUrl; };
  plugin.showRefreshResult = () => {};
  await plugin.refreshAllCachedDomains();
  assert.equal(refreshed, expected);
});

test("unchanged links reuse external icon state and respect Link Icon priority", (t) => {
  const { plugin, elements, style } = setup(t);
  plugin.cache[key] = entry(key, 1);
  const read = t.mock.method(globalThis, "getComputedStyle", () => {
    assert.ok(style.sheet.disabled);
    return { backgroundImage: "url(curated.svg)" };
  });
  plugin.scanLinks();
  plugin.scanLinks();
  assert.equal(read.mock.callCount(), 1);
  assert.ok(!plugin.iconRules.get(key).includes("!important"));
  assert.equal(style.sheet.disabled, false);
  plugin.settings.linkIconMode = "auto";
  plugin.scanLinks();
  assert.ok(plugin.iconRules.get(key).includes("!important"));
  elements[0].dataset.href += "/other";
  plugin.scanLinks();
  assert.equal(read.mock.callCount(), 2);
});

test("public fc/fd domains resolve, root probes stay bounded and direct mode avoids services", async (t) => {
  setup(t);
  let peak = 0, active = 0;
  const urls = [];
  globalThis.fetch = async (_, options) => {
    urls.push(JSON.parse(options.body).url);
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    throw new Error("offline");
  };
  for (const domain of ["fcsite.com", "fdsite.com"]) {
    await resolver.resolveBestIcon("https://" + domain, { mode: "direct", fallback: "none" });
  }
  assert.equal(urls.length, 10);
  assert.equal(peak, 2);
  assert.ok(urls.every((url) => /^https:\/\/f[cd]site\.com\//.test(url)));
});

test("the parent site's icon wins before third-party services, even with paired probes", async (t) => {
  setup(t);
  const urls = [];
  globalThis.fetch = async (_, options) => {
    const { url } = JSON.parse(options.body);
    urls.push(url);
    if (!["https://example.com/favicon.svg", "https://example.com/favicon.png"].includes(url)) throw new Error("missing");
    if (url.endsWith(".svg")) await tick();
    const data = { body: "aWNvbg==", status: 200, contentType: "image/png" };
    return { ok: true, json: async () => ({ code: 0, data }) };
  };
  const result = await resolver.resolveBestIcon("https://" + key, { mode: "mainland", providerPreset: "auto" });
  assert.equal(result.source, "parent domain example.com · root favicon.svg");
  assert.ok(urls.every((url) => new URL(url).hostname.endsWith("example.com")));
});

test("pausing cancels an in-flight request without persisting a failure", async (t) => {
  const { plugin, saved, removed } = setup(t);
  const old = plugin.cache[key] = entry();
  let calls = 0;
  globalThis.fetch = async (_, { signal }) => new Promise((_, reject) => {
    calls++;
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  });
  const pending = plugin.fetchAndCache(scope, "https://" + key);
  await tick();
  plugin.settings.pauseAutomaticFetch = true;
  plugin.cancelAutomaticRequests();
  assert.equal(await pending, false);
  assert.equal(calls, 1);
  assert.equal(plugin.cache[key], old);
  assert.equal(plugin.activeFetches, 0);
  assert.equal(plugin.failedDomains.size, 0);
  assert.deepEqual([saved, removed], [[], []]);
});

test("cleanup runs at most six file requests and refuses paths outside its directory", async (t) => {
  const { plugin } = setup(t);
  let active = 0, peak = 0, calls = 0;
  globalThis.fetch = async () => {
    calls++;
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    return { ok: true, json: async () => ({ code: 0 }) };
  };
  const paths = Array.from({ length: 50 }, (_, i) => entry("d" + i + ".com").url);
  paths.push("/public/auto-favicon/../other.png", "/public/auto-favicon-other/icon.png");
  await Promise.all(paths.map((url) => plugin.removeCachedFile(url)));
  assert.equal(peak, 6);
  assert.equal(calls, 50);
});

test("a rejected batch cannot leak into a later saved snapshot", async (t) => {
  const { plugin } = setup(t);
  const old = plugin.cache[key] = entry();
  let later;
  let count = 0;
  plugin.saveData = async () => {
    if (++count === 1) {
      later = plugin.commitCache((next) => { next.other = entry("other"); return true; });
      throw new Error("disk error");
    }
    return { code: 0 };
  };
  const result = await Promise.allSettled([
    plugin.commitCache((next) => { delete next[key]; return true; }),
    plugin.commitCache((next) => { next.failed = entry("failed"); return true; }),
  ]);
  assert.ok(result.every(({ status }) => status === "rejected"));
  await later;
  assert.equal(plugin.cache[key], old);
  assert.ok(!plugin.cache.failed && plugin.cache.other);
});

test("ordinary text edits do not schedule a scan while relevant link changes do", (t) => {
  const { plugin } = setup(t);
  const scans = t.mock.method(plugin, "scheduleScan", () => {});
  Plugin.prototype.startObserver.call(plugin);
  const observer = plugin.observer;
  assert.ok(!observer.options.characterData);
  const link = Object.assign(new Element(), { matches: () => true, closest: () => true });
  const unrelated = Object.assign(new Element(), { matches: () => false, querySelector: () => null });
  const insert = (node) => observer.notify([{ type: "childList", target: link, addedNodes: [node], removedNodes: [] }]);
  insert({ nodeType: 3 });
  insert(unrelated);
  assert.equal(scans.mock.callCount(), 0);
  insert(link);
  observer.notify([{ type: "attributes", target: link }]);
  assert.equal(scans.mock.callCount(), 2);
});

test("a stalled network chain stops on the resolution deadline", async (t) => {
  setup(t);
  let calls = 0;
  globalThis.fetch = async (_, { signal }) => new Promise((_, reject) => {
    calls++;
    signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
  });
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms) => schedule(callback, ms === 25_000 ? 1 : ms));
  const result = await resolver.resolveBestIcon("https://" + key, { mode: "mainland", providerPreset: "auto", fallback: "monogram" });
  assert.equal(result.source, "generated monogram");
  assert.equal(calls, 1);
});

test("nonzero kernel response leaves the old index and file in place", async (t) => {
  const { plugin, removed } = setup(t);
  const old = plugin.cache[key] = entry();
  t.mock.method(resolver, "resolveBestIcon", realIcon);
  plugin.saveData = async () => ({ code: 500, msg: "write failed" });
  assert.equal(await plugin.fetchAndCache(scope, "https://" + key), false);
  assert.equal(plugin.cache[key], old);
  assert.equal(removed.length, 1);
  assert.match(removed[0], /-refresh-/);
  assert.ok(!removed.includes("/data" + old.url));
});

test("an ambiguous timeout preserves both files and releases the next batch", async (t) => {
  const { plugin, removed } = setup(t);
  const old = plugin.cache[key] = entry();
  t.mock.method(resolver, "resolveBestIcon", realIcon);
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (cb, ms) => schedule(cb, ms === 10000 ? 5 : ms));
  plugin.saveData = () => new Promise(() => {});
  assert.equal(await plugin.fetchAndCache(scope, "https://" + key), false);
  assert.equal(plugin.cache[key], old);
  assert.deepEqual(removed, []);
  plugin.saveData = async () => ({ code: 0 });
  assert.ok(await plugin.commitCache((next) => { next.second = entry("second"); return true; }));
  assert.ok(plugin.cache.second);
});

test("an offline first visit retries in ten minutes, definitive 404s in 90 days", async (t) => {
  const { plugin, requests } = setup(t);
  assert.ok(await plugin.fetchAndCache(scope, "https://" + key));
  const temporary = plugin.cache[key];
  assert.equal(temporary.temporary, true);
  assert.equal(plugin.expiresAt(temporary) - temporary.fetchedAt, 600000);
  plugin.scanLinks();
  assert.equal(plugin.pendingFetches.size, 0);
  assert.ok(requests.length);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (path, options) => path === "/api/network/forwardProxy"
    ? { ok: true, json: async () => ({ code: 0, data: { status: 404, body: "" } }) }
    : previousFetch(path, options);
  temporary.fetchedAt -= 601000;
  plugin.scanLinks();
  assert.ok(await plugin.pendingFetches.get(key).promise);
  const permanent = plugin.cache[key];
  assert.equal(plugin.expiresAt(permanent) - permanent.fetchedAt, 90 * day);
  assert.equal(permanent.url, temporary.url);
});

test("a stale background check cannot hide a pin after newer verification succeeds", async (t) => {
  const { plugin } = setup(t);
  const pin = plugin.cache[key] = { ...entry(), pinned: true };
  let finish;
  plugin.isStoredIconUsable = () => new Promise((resolve) => { finish = resolve; });
  const slow = plugin.rebuildRules();
  plugin.isStoredIconUsable = async () => true;
  await plugin.rebuildRules();
  finish(false);
  await slow;
  await plugin.rebuildRules();
  assert.ok(plugin.verified.has(pin));
  assert.ok(!plugin.unavailable.has(pin));
  assert.ok(plugin.iconRules.has(key));
});

test("unreadable pins are rechecked locally without a manual rebuild or network", async (t) => {
  const { plugin, requests } = setup(t);
  plugin.cache[key] = { ...entry(), pinned: true };
  let retry;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (cb, ms) => {
    if (ms === 60000) { retry = cb; return; }
    return schedule(cb, ms);
  });
  plugin.isStoredIconUsable = async () => false;
  await plugin.rebuildRules();
  assert.ok(!plugin.iconRules.has(key));
  plugin.isStoredIconUsable = async () => true;
  retry();
  await tick();
  assert.ok(plugin.iconRules.has(key));
  assert.deepEqual(requests, []);
});

test("startup finishes with the open document before a slow background icon", async (t) => {
  const { plugin } = setup(t);
  plugin.cache.other = entry("other");
  plugin.cache[key] = entry(key, 1);
  const order = [];
  let finish;
  plugin.isStoredIconUsable = async (url) => {
    order.push(url);
    return url === plugin.cache.other.url ? new Promise((r) => { finish = r; }) : true;
  };
  await plugin.rebuildRules(true);
  assert.equal(order[0], plugin.cache[key].url);
  assert.ok(plugin.iconRules.has(key) && !plugin.iconRules.has("other"));
  finish(true);
  await tick();
  assert.ok(plugin.iconRules.has("other"));
});

test("domain replacement updates the derived route before unlinking the old file", async (t) => {
  const { plugin, removed, style } = setup(t, ["https://docs.qq.com/doc/private"]);
  const domain = "docs.qq.com";
  const old = plugin.cache[domain] = entry(domain);
  plugin.settings.pauseAutomaticFetch = true;
  await plugin.rebuildRules();
  plugin.scanLinks();
  t.mock.method(resolver, "resolveBestIcon", realIcon);
  assert.ok(await plugin.fetchAndCache(scopeForUrl("https://" + domain), "https://" + domain, "manual"));
  assert.ok(removed.includes("/data" + old.url));
  assert.ok(!style.textContent.includes(old.url));
  assert.ok(plugin.iconRules.get(domain + "::doc").includes(plugin.cache[domain].url));
});

test("one style override regenerates only the affected monogram locally while paused", async (t) => {
  const { plugin, requests, removed } = setup(t);
  plugin.settings.pauseAutomaticFetch = true;
  const old = plugin.cache[key] = { ...entry(), source: "generated monogram" };
  const other = plugin.cache.other = { ...entry("other"), source: "generated monogram" };
  const before = structuredClone(plugin.settings);
  plugin.settings.monogramOverrides = { [key]: { letter: "Z", shape: "circle" } };
  await plugin.updateMonograms(before);
  assert.notEqual(plugin.cache[key].url, old.url);
  assert.equal(plugin.cache[key].fetchedAt, old.fetchedAt);
  assert.equal(plugin.cache.other, other);
  assert.deepEqual(removed, ["/data" + old.url]);
  assert.deepEqual(requests, []);
});

test("direct mode filters platform, HTML and manifest origins in both resolution flows", async (t) => {
  setup(t);
  const original = globalThis.DOMParser;
  t.after(() => { globalThis.DOMParser = original; });
  globalThis.DOMParser = class {
    parseFromString() {
      const link = { rel: "icon", media: "", type: "image/png", getAttribute: () => "https://cdn.example.org/icon.png" };
      return { querySelectorAll: () => [link], querySelector: () => ({ getAttribute: () => "https://cdn.example.org/manifest" }) };
    }
  };
  const sent = [];
  globalThis.fetch = async (_, options) => {
    const request = JSON.parse(options.body);
    sent.push(request);
    return { ok: true, json: async () => ({ code: 0, data: { status: 200, body: request.responseEncoding === "text" ? "<html>" : "" } }) };
  };
  const url = "https://docs.qq.com/doc/id";
  const options = { scope: scopeForUrl(url), mode: "direct", fallback: "none" };
  assert.equal(await resolver.resolveBestIcon(url, options), null);
  assert.deepEqual(await resolver.discoverIconCandidates(url, options), []);
  assert.ok(sent.length > 0);
  assert.ok(sent.every((r) => ["docs.qq.com", "qq.com"].includes(new URL(r.url).hostname) && r.redirect === false));
});

test("a fast SVG cancels the speculative PNG probe", async (t) => {
  setup(t);
  let aborted = false;
  globalThis.fetch = async (_, { signal, body }) => {
    const { url } = JSON.parse(body);
    if (url.endsWith(".png")) return new Promise((_, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(new Error("cancelled")); });
    });
    if (!url.endsWith(".svg")) throw new Error("missing");
    return { ok: true, json: async () => ({ code: 0, data: { status: 200, body: "aWNvbg==", contentType: "image/svg+xml" } }) };
  };
  const icon = await resolver.resolveBestIcon("https://" + key, { mode: "direct" });
  assert.equal(icon.source, "root favicon.svg");
  assert.ok(aborted);
});

test("unchanged links skip CSS assembly and support IDN, case and explicit ports", (t) => {
  const links = ["https://EXAMPLE.COM/a", "https://例子.测试/b", "https://docs.qq.com:443/doc/test"];
  const { plugin } = setup(t, links);
  for (const url of links) {
    const item = scopeForUrl(url);
    plugin.cache[item.key] = entry(item.domain, 1);
  }
  const build = t.mock.method(plugin, "createRule");
  plugin.scanLinks();
  plugin.scanLinks();
  assert.equal(build.mock.callCount(), 3);
  assert.match(plugin.iconRules.get("example.com"), /example\.com\/" i\]/);
  assert.ok(plugin.iconRules.get(scopeForUrl(links[1]).key).includes("例子.测试"));
  assert.ok(plugin.iconRules.get("docs.qq.com::doc").includes("docs.qq.com:443/doc"));
});

test("NoCode picker requests only the entry until explicit authorization and aborts on close", async (t) => {
  const { plugin } = setup(t);
  const actions = new Map();
  const root = { isConnected: true, append() {} };
  let close;
  const originalOption = globalThis.Option;
  const originalDialog = modules.siyuan.Dialog;
  t.after(() => { globalThis.Option = originalOption; modules.siyuan.Dialog = originalDialog; });
  modules.siyuan.Dialog = class {
    constructor(options) {
      close = options.destroyCallback;
      this.element = { querySelector: () => root };
    }
  };
  globalThis.Option = class {};
  document.createElement = () => ({
    add() {}, append() {}, replaceChildren() {}, setAttribute() {}, removeAttribute() {}, hasAttribute: () => false,
    addEventListener(event, cb) { if (event === "click") actions.set(this.textContent, cb); },
  });
  const calls = [];
  t.mock.method(resolver, "discoverIconCandidates", async (url, options) => {
    calls.push(url);
    if (calls.length === 1) return [];
    return new Promise((resolve) => options.signal.addEventListener("abort", () => resolve([])));
  });
  const href = "https://nocode.host/abc123/private?token=secret#fragment";
  plugin.openIconPicker(scopeForUrl(href), href, () => {});
  await tick();
  assert.deepEqual(calls, ["https://nocode.host/abc123"]);
  actions.get("loadPageCandidates")();
  await tick();
  assert.equal(calls[1], "https://nocode.host/abc123/private");
  assert.equal(plugin.activeFetches, 1);
  root.isConnected = false;
  close();
  await tick();
  assert.equal(plugin.activeFetches, 0);
});

test("staggered completions coalesce without starving the last write", async (t) => {
  const links = Array.from({ length: 100 }, (_, i) => "https://d" + i + ".com/");
  const { plugin, saved } = setup(t, links);
  for (const href of links) {
    const domain = new URL(href).hostname;
    plugin.cache[domain] = entry(domain);
  }
  let jobs = 0;
  t.mock.method(resolver, "resolveBestIcon", async () => {
    await delay(50 + jobs++ % 7 * 20);
    return realIcon();
  });
  const render = t.mock.method(plugin, "writeRules");
  const build = t.mock.method(plugin, "createRule");
  plugin.scanLinks();
  const results = await Promise.all([...plugin.pendingFetches.values()].map((p) => p.promise));
  assert.equal(results.filter(Boolean).length, 100);
  assert.ok(saved.length < 25);
  assert.ok(render.mock.callCount() < 25);
  const before = build.mock.callCount();
  plugin.scanLinks();
  assert.equal(build.mock.callCount(), before);
  assert.ok(Object.values(saved.at(-1)[1]).every((item) => item.url.includes("-refresh-")));
  t.diagnostic("100 staggered entries: " + saved.length + " index writes, " + render.mock.callCount() + " style flushes");
});

test("unloading discards a queued cache replacement and does not remove the old file", async (t) => {
  const { plugin, saved, removed } = setup(t);
  const old = plugin.cache[key] = entry();
  t.mock.method(resolver, "resolveBestIcon", realIcon);
  const pending = plugin.fetchAndCache(scope, "https://" + key);
  await tick();
  assert.equal(plugin.edits.length, 1);
  plugin.onunload();
  assert.equal(await pending, false);
  assert.equal(plugin.cache[key], old);
  assert.equal(saved.length, 0);
  assert.ok(!removed.includes("/data" + old.url));
});
