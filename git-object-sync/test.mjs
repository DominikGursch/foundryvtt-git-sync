import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("./scripts/main.js", import.meta.url), "utf8");
const mockToken = "mock-session-credential-not-a-real-PAT";

function credentialDialog(value = mockToken, action = "save", capture = () => {}) {
  return async (options) => {
    capture(options);
    const input = { value };
    const dialog = { element: { querySelector: () => input } };
    try {
      options.render?.(null, dialog);
      return await options.buttons.find((button) => button.action === action).callback?.(null, null, dialog);
    } finally {
      options.close?.(null, dialog);
      assert.equal(input.value, "");
    }
  };
}

function loadModule(fetch, hooks = { once() {} }, globals = {}) {
  const context = createContext({
    Hooks: hooks,
    game: {
      user: { id: "gm", isGM: true },
      i18n: { format: (key) => key },
      settings: {
        get: (_, key) => {
          assert.notEqual(key, "githubToken", "legacy credentials must never be read");
          return ({ githubRepo: "example/content" })[key];
        },
        set: async (_, key, value) => {
          assert.equal(key, "githubToken");
          assert.equal(value, "");
        }
      }
    },
    foundry: {
      applications: { api: { ApplicationV2: class {}, DialogV2: { wait: credentialDialog() } } },
      utils: { setProperty: (data, path, value) => {
      const keys = path.split(".");
      const prop = keys.pop();
      const target = keys.reduce((obj, key) => (obj[key] ??= {}), data);
      target[prop] = value;
    } } },
    URL, AbortController, TextEncoder, TextDecoder, atob, crypto: webcrypto, fetch,
    setTimeout: (callback) => callback(),
    ...globals
  });
  runInContext(source, context);
  return context;
}

const id = "Item1234";
const oldPath = `items/Old_name__${id}.json`;
const newPath = `items/New_name__${id}.json`;
const item = (name) => ({
  documentName: "Item", id, name,
  toObject: () => ({ _id: id, name })
});

test("world JSON imports into an unlocked target pack, preserving ID and applying the asset prefix", async () => {
  const data = { _id: id, name: "Old name", img: "Item/rope.png", _stats: { systemId: "test-system" } };
  const ctx = loadModule(async () => Response.json({ content: Buffer.from(JSON.stringify(data)).toString("base64") }));
  await ctx.openCredentialDialog();
  const created = [];
  const updated = [];
  const pack = {
    collection: "world.gear", documentName: "Item", metadata: { packageType: "world" },
    locked: false, getDocument: async (key) => created.find(([doc]) => doc._id === key)
      ? { update: async (doc) => updated.push(doc) } : null
  };
  ctx.game.packs = { filter: (fn) => [pack].filter(fn) };
  ctx.game.system = { id: "test-system" };
  ctx.game.release = { generation: 12 };
  ctx.game.settings.get = (_, key) => ({ githubRepo: "example/content", overwriteImport: true })[key];
  ctx.foundry.utils.getProperty = (obj, path) => path.split(".").reduce((value, key) => value?.[key], obj);
  ctx.getDocumentClass = () => ({ create: async (doc, opts) => created.push([doc, opts]) });
  const opts = { packCollection: pack.collection, assetPrefix: "worlds/example/custom/Items" };
  const tree = new Map([[oldPath, "blob-sha"]]);

  assert.equal(await ctx.importValue("Item", oldPath, tree, opts), "created");
  assert.equal(created[0][0]._id, id);
  assert.equal(created[0][0].img, "worlds/example/custom/Items/rope.png");
  assert.equal(created[0][1].pack, pack.collection);
  assert.equal(created[0][1].keepId, true);
  assert.equal(await ctx.importValue("Item", oldPath, tree, opts), "updated");
  assert.equal(updated[0]._id, id);
  assert.equal(created.length, 1);
  pack.locked = true;
  await assert.rejects(ctx.importValue("Item", oldPath, tree, opts), /InvalidImportPack/);
});

test("creating an import destination does not reuse a colliding compendium ID", async () => {
  const ctx = loadModule();
  await ctx.openCredentialDialog();
  ctx.game.packs = new Map([["world.gear", {}]]);
  ctx.foundry.documents = { collections: { CompendiumCollection: { createCompendium: async (data) => data } } };
  const pack = await ctx.createImportTargetPack("Item", { slugify: () => "gear" });
  assert.equal(pack.name, "gear-2");
  assert.equal(pack.type, "Item");
});

test("export status compares a renamed item to its original path", async () => {
  const ctx = loadModule(async () =>
    Response.json({ content: Buffer.from(prior.json).toString("base64") })
  );
  await ctx.openCredentialDialog();
  const { buildExportJson, gitBlobSha1, indexExportPaths, exportDeltaStatus } = ctx;
  const renamed = buildExportJson(item("New name"), false, false);
  const prior = buildExportJson(item("Old name"), false, false);
  const otherPath = `compendia/world.gear/Other_name__${id}.json`;
  const tree = new Map([[otherPath, "other-pack"]]);
  assert.equal(await exportDeltaStatus(renamed, tree, indexExportPaths(tree)), "new");
  tree.set(oldPath, await gitBlobSha1(prior.json));
  assert.equal(await exportDeltaStatus(renamed, tree, indexExportPaths(tree)), "changed");
  tree.set(oldPath, await gitBlobSha1(renamed.json));
  assert.equal(await exportDeltaStatus(renamed, tree, indexExportPaths(tree)), "unchanged");
});

test("re-export after import ignores only top-level Foundry timestamps and JSON formatting", async () => {
  const path = `items/Bungee_Cord__${id}.json`;
  const remote = { name: "Bungee-Seil", _id: id, _stats: { createdTime: 1, modifiedTime: 2, coreVersion: "12" } };
  const raw = `${JSON.stringify(remote, null, 2)}\n`;
  const ctx = loadModule(async () =>
    Response.json({ content: Buffer.from(raw).toString("base64") })
  );
  await ctx.openCredentialDialog();
  const { gitBlobSha1, indexExportPaths, exportDeltaStatus, documentContentStatus } = ctx;
  const local = { _id: id, _stats: { coreVersion: "12", modifiedTime: 3, createdTime: 3 }, name: remote.name };
  const tree = new Map([[path, await gitBlobSha1(raw)]]);
  assert.equal(await exportDeltaStatus({
    folder: "items", fileName: `Bungee-Seil__${id}.json`, json: JSON.stringify(local)
  }, tree, indexExportPaths(tree)), "unchanged");
  assert.equal(documentContentStatus(JSON.stringify({
    ...local, _stats: { ...local._stats, coreVersion: "13" }
  }), remote), "changed");
  assert.equal(documentContentStatus(JSON.stringify({ ...local, system: { values: [2, 1] } }), {
    ...remote, system: { values: [1, 2] }
  }), "changed");
});

test("import compares preview data without downloading it again", () => {
  const { game, buildExportJson, importDeltaStatus } = loadModule();
  const local = item("Old name");
  local.toObject = () => ({
    _id: id, name: local.name, img: "Item/rope.png", _stats: { createdTime: 3, modifiedTime: 3 }
  });
  game.items = new Map([[id, local]]);
  const prior = JSON.parse(buildExportJson(local, false, false).json);
  prior._stats = { createdTime: 1, modifiedTime: 2 };
  const entry = { base: `Old_name__${id}.json` };
  assert.equal(importDeltaStatus("Item", entry, prior, false, false), "unchanged");
  assert.equal(importDeltaStatus("Item", entry, { ...prior, img: "Item/other.png" }, false, false), "changed");
});

test("a concurrent first export is updated rather than duplicated after retry", async () => {
  let branchTip = "base1";
  const writes = [];
  const ctx = loadModule(async (url, { method, body, headers, redirect, credentials }) => {
    assert.equal(headers.Authorization, `Bearer ${mockToken}`);
    assert.equal(redirect, "error");
    assert.equal(credentials, "omit");
    assert.ok(!url.includes(mockToken));
    assert.ok(!body?.includes(mockToken));
    const path = new URL(url).pathname.replace("/repos/example/content/git/", "");
    const payload = body && JSON.parse(body);
    switch (`${method} ${path}`) {
      case "GET ref/heads/main":
        return Response.json({ object: { sha: branchTip } });
      case "GET commits/base1":
      case "GET commits/base2":
        return Response.json({ tree: { sha: `tree-${branchTip}` } });
      case "GET trees/tree-base1":
        return Response.json({ tree: [] });
      case "GET trees/tree-base2":
        return Response.json({ tree: [{ type: "blob", path: oldPath, sha: "old-blob" }] });
      case "POST blobs":
        assert.deepEqual(JSON.parse(payload.content), {
          _id: id, name: "New name", flags: { "git-object-sync": { folderPath: [] } }
        });
        return Response.json({ sha: "new-blob" });
      case "POST trees":
        writes.push(payload);
        return Response.json({ sha: "new-tree" });
      case "POST commits":
        return Response.json({ sha: "new-commit" });
      case "PATCH refs/heads/main":
        if (branchTip === "base1") {
          branchTip = "base2";
          return new Response("Update is not a fast forward", { status: 422 });
        }
        return Response.json({});
      default:
        assert.fail(`Unexpected request: ${method} ${path}`);
    }
  });
  await ctx.openCredentialDialog();
  await ctx.exportDocument(item("New name"));
  assert.deepEqual(writes.map(({ base_tree, tree }) => [base_tree, tree.map(({ path, sha }) => [path, sha])]), [
    ["tree-base1", [[newPath, "new-blob"]]],
    ["tree-base2", [[oldPath, "new-blob"]]]
  ]);
});

test("historical duplicate paths are not chosen arbitrarily", () => {
  const { indexExportPaths, resolveExportPath } = loadModule();
  const index = indexExportPaths(new Map([[oldPath, "old"], [newPath, "new"]]));
  assert.equal(resolveExportPath(newPath, index), newPath);
  assert.equal(resolveExportPath(`items/Third_name__${id}.json`, index), null);
});

test("v13 uses the configured FilePicker implementation for asset directories and uploads", async () => {
  const ctx = loadModule();
  await ctx.openCredentialDialog();
  const calls = [];
  ctx.File = class File { constructor(parts, name) { this.name = name; } };
  ctx.foundry.applications = { apps: { FilePicker: { implementation: {
    createDirectory: async (source, path) => calls.push(["directory", source, path]),
    upload: async (source, path, file) => calls.push(["upload", source, path, file.name])
  } } } };
  await ctx.ensureDir("worlds/test");
  await ctx.uploadBytes("worlds/test", "rope.png", new Uint8Array([1]));
  assert.deepEqual(calls, [
    ["directory", "data", "worlds"],
    ["directory", "data", "worlds/test"],
    ["upload", "data", "worlds/test", "rope.png"]
  ]);
});

test("v12 retains the legacy FilePicker and document class APIs", async () => {
  const ctx = loadModule();
  await ctx.openCredentialDialog();
  const calls = [];
  ctx.FilePicker = { createDirectory: async (source, path) => calls.push([source, path]) };
  ctx.getDocumentClass = (type) => ({ type });
  await ctx.ensureDir("assets");
  assert.deepEqual(calls, [["data", "assets"]]);
  assert.equal(ctx.documentClass("Item").type, "Item");
  ctx.foundry.utils.getDocumentClass = (type) => ({ type: `v13-${type}` });
  assert.equal(ctx.documentClass("Item").type, "v13-Item");
});

test("v13 context hooks exclude compendiums and resolve native directory rows", () => {
  const handlers = new Map();
  const ctx = loadModule(undefined, {
    on: (name, callback) => handlers.set(name, callback),
    once: (name, callback) => { if (name === "setup") callback(); }
  });
  class Compendium {}
  ctx.foundry.applications = { sidebar: { apps: { Compendium } } };
  ctx.game.user = { isGM: true };
  const options = [];
  handlers.get("getItemContextOptions")(new Compendium(), options);
  assert.equal(options.length, 0);
  handlers.get("getItemContextOptions")({}, options);
  assert.equal(options.length, 1);
  assert.equal(options[0].condition(), true);
  assert.equal(ctx.contextMenuDocumentId({ closest: () => ({ dataset: { entryId: id } }) }), id);
  assert.equal(ctx.contextMenuDocumentId({ jquery: "3.7", 0: { dataset: { documentId: id } } }), id);
  const legacy = [];
  handlers.get("getItemDirectoryEntryContext")({}, legacy);
  assert.equal(legacy.length, 1);
});

test("directory buttons accept native v13 elements without a jQuery global", () => {
  const ctx = loadModule();
  ctx.game.user = { isGM: true };
  const listeners = {};
  const wrap = {
    style: {},
    querySelector: (selector) => ({ addEventListener: (_, listener) => { listeners[selector] = listener; } })
  };
  ctx.document = { createElement: () => wrap };
  let inserted;
  const header = { querySelector: () => null, appendChild: (node) => { inserted = node; } };
  const root = { querySelector: (selector) => selector === ".directory-header" ? header : null };
  let exported = false;
  ctx.injectActionButtons(root, () => { exported = true; }, () => {});
  assert.equal(inserted, wrap);
  listeners[".gos-export"]();
  assert.equal(exported, true);
});

test("v12 data is migrated before a v13 world item is created or overwritten", async () => {
  const ctx = loadModule();
  await ctx.openCredentialDialog();
  const writes = [];
  let existing = null;
  ctx.game.system = { id: "cyberpunk-red-core", version: "0.93.1" };
  ctx.game.release = { generation: 13 };
  ctx.game.version = "13.345";
  ctx.game.items = { get: () => existing };
  ctx.game.settings.get = (_, key) => key === "overwriteImport";
  ctx.foundry.utils.isNewerVersion = (a, b) => {
    const left = a.split(".").map(Number);
    const right = b.split(".").map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if ((left[i] || 0) !== (right[i] || 0)) return (left[i] || 0) > (right[i] || 0);
    }
    return false;
  };
  ctx.foundry.utils.getDocumentClass = () => ({
    migrateDataSafe: (data) => { data.system.migrated = true; },
    create: async (data, options) => writes.push({ data, options })
  });
  const data = () => ({ _id: id, system: {}, _stats: {
    systemId: "cyberpunk-red-core", systemVersion: "0.92.0", coreVersion: "12.331"
  } });
  assert.equal(ctx.checkImportCompatibility("Item", data()).level, "older");
  assert.equal(await ctx.importDataDoc("Item", data(), { folderMode: "none" }), "created");
  assert.equal(writes[0].data.system.migrated, true);
  assert.equal(writes[0].options.keepId, true);
  existing = { update: async (doc) => writes.push({ data: doc }) };
  assert.equal(await ctx.importDataDoc("Item", data(), { folderMode: "none" }), "updated");
  assert.equal(writes[1].data.system.migrated, true);
});

test("v13 selection dialog wires and confirms using the native element", async () => {
  const ctx = loadModule();
  const root = { querySelector: () => null, querySelectorAll: () => [] };
  let rendered;
  let confirmed;
  ctx.foundry.applications = { api: { DialogV2: { wait: async (options) => {
    const dialog = { element: root };
    options.render(new Event("render"), dialog);
    await options.buttons[0].callback(null, null, dialog);
  } } } };
  ctx.Event = Event;
  await ctx.openSelectionDialog({
    title: "Test", content: "", confirmLabel: "OK", confirmIcon: "test",
    onRender: (element) => { rendered = element; },
    onConfirm: (element) => { confirmed = element; }
  });
  assert.equal(rendered, root);
  assert.equal(confirmed, root);
});

test("both import dialogs show a server-path example and folder picker", () => {
  const ctx = loadModule();
  ctx.game.packs = { filter: () => [] };
  for (const html of [ctx.importOptionsHtml("Item"), ctx.compendiumImportOptionsHtml()]) {
    assert.match(html, /placeholder="worlds\/cyberpunk-red\/custom\/Items"/);
    assert.match(html, /type="button" class="gos-asset-picker"/);
  }
});

for (const version of [12, 13]) {
  test(`v${version} asset folder picker preserves manual paths and accepts only user-data folders`, async () => {
    const ctx = loadModule();
    ctx.Event = Event;
    let picker;
    let click;
    const warnings = [];
    ctx.ui = { notifications: { warn: (message) => warnings.push(message) } };
    class Picker {
      constructor(options) {
        this.options = options;
        this.activeSource = options.activeSource;
        picker = this;
      }
      render(open) { assert.equal(open, true); }
    }
    if (version === 13) ctx.foundry.applications.apps = { FilePicker: { implementation: Picker } };
    else ctx.FilePicker = Picker;
    const input = {
      value: "  worlds/example/custom  ",
      dispatchEvent: (event) => assert.equal(event.type, "change")
    };
    const button = { addEventListener: (_, listener) => { click = listener; } };
    ctx.wireAssetTargetPicker({
      querySelector: (selector) => selector === ".gos-asset-picker" ? button : input
    });
    await click();
    assert.equal(picker.options.current, "worlds/example/custom");
    assert.equal(picker.options.type, "folder");
    assert.equal(picker.options.activeSource, "data");
    picker.activeSource = "s3";
    picker.options.callback("external/folder");
    assert.equal(input.value, "  worlds/example/custom  ");
    assert.deepEqual(warnings, ["GOS.Dialog.AssetDataSourceOnly"]);
    picker.activeSource = "data";
    picker.options.callback("worlds/example/custom/Items");
    assert.equal(input.value, "worlds/example/custom/Items");
    ctx.game.user.isGM = false;
    assert.throws(() => picker.options.callback("other"), /GM/);
    assert.equal(input.value, "worlds/example/custom/Items");
  });
}

test("selection markup leaves styles outside the dialog and shows export paths as literal text", () => {
  const ctx = loadModule();
  const labels = JSON.parse(readFileSync(new URL("./lang/en.json", import.meta.url), "utf8"));
  ctx.game.i18n.format = (key, data) => (labels[key] ?? key).replace("{count}", data.count);
  const html = ctx.buildCheckboxList([{ value: "rope", label: "Rope", status: "new" }], ctx.exportOptionsHtml());
  assert.doesNotMatch(html, /<style\b|\sstyle=/i);
  assert.match(html, /assets\/&lt;type&gt;\/…/);
  assert.match(html, /type="search"[^>]+aria-label="Search entries"/);
  assert.match(html, /role="status">0 selected/);
});

test("select all follows search and delta filters while the count includes hidden selections", () => {
  const ctx = loadModule();
  ctx.game.i18n.format = (_, { count }) => `${count} selected`;
  const element = (properties = {}) => {
    const listeners = new Map();
    return {
      ...properties,
      addEventListener: (name, callback) => listeners.set(name, callback),
      fire: (name, target) => listeners.get(name)({ target })
    };
  };
  const rows = [["rope", "changed"], ["blade", "new"], ["rope", "unchanged"]].map(([search, status]) => {
    const item = { dataset: { search, status } };
    item.classList = { toggle: (_, hide) => { item.hidden = hide; } };
    return item;
  });
  const boxes = rows.map((item) => ({ name: "gos", checked: false, closest: () => item.hidden ? item : null }));
  const search = element({ value: "" });
  const delta = element({ checked: true });
  const all = element();
  const count = {};
  const root = element({
    querySelector: (selector) => ({
      ".gos-search-input": search, ".gos-opt-deltafilter": delta,
      ".gos-select-all": all, ".gos-selected-count": count
    })[selector],
    querySelectorAll: (selector) => ({ ".gos-row": rows, 'input[name="gos"]': boxes })[selector] ?? []
  });
  ctx.wireSelectAll(root);
  boxes[1].checked = true;
  root.fire("change", boxes[1]);
  assert.equal(all.indeterminate, true);
  search.value = "rope";
  search.fire("input");
  all.checked = true;
  all.fire("change");
  assert.deepEqual(boxes.map((box) => box.checked), [true, true, false]);
  assert.equal(count.textContent, "2 selected");
  rows[0].dataset.status = "unchanged";
  root.fire("gos-status-change");
  assert.equal(all.disabled, true);
  assert.equal(count.textContent, "2 selected");
});

function securityHarness(fetch = async () => Response.json({})) {
  const lifecycle = new Map();
  const events = new Map();
  const registrations = new Map();
  const menus = new Map();
  const writes = [];
  const messages = [];
  const persisted = new Map([
    ["githubRepo", "example/content"], ["githubBranch", "main"], ["githubToken", "mock-legacy-revoked"]
  ]);
  const ctx = loadModule(fetch, {
    once: (name, callback) => lifecycle.set(name, callback),
    on() {}
  }, {
    addEventListener: (name, callback) => events.set(name, callback),
    console: Object.fromEntries(["log", "warn", "error"].map((level) =>
      [level, (...args) => messages.push(args.map(String).join(" "))]))
  });
  ctx.game.settings = {
    register: (_, key, data) => registrations.set(key, data),
    registerMenu: (_, key, data) => menus.set(key, data),
    get: (_, key) => {
      assert.notEqual(key, "githubToken", "must not read or adopt the legacy token");
      return persisted.get(key);
    },
    set: async (module, key, value) => {
      writes.push([module, key, value]);
      persisted.set(key, value);
    }
  };
  ctx.game.modules = new Map([["git-object-sync", {}]]);
  ctx.ui = { notifications: { error: (message) => messages.push(message) } };
  ctx.game.socket = { emit: () => assert.fail("module must not emit socket messages") };
  for (const storage of ["localStorage", "sessionStorage", "indexedDB"]) {
    Object.defineProperty(ctx, storage, { get: () => assert.fail(`${storage} must not be used`) });
  }
  ctx.document = {};
  Object.defineProperty(ctx.document, "cookie", {
    get: () => assert.fail("cookies must not be used"), set: () => assert.fail("cookies must not be used")
  });
  lifecycle.get("init")();
  return { ctx, lifecycle, events, registrations, menus, writes, messages, persisted };
}

test("GM credentials can be entered, replaced and cleared without persisting or displaying the secret", async () => {
  const sent = [];
  const harness = securityHarness(async (url, options) => {
    sent.push({ url, options });
    return Response.json({});
  });
  const { ctx, menus, writes, messages, registrations } = harness;
  assert.equal(menus.get("sessionCredentials").restricted, true);
  assert.equal(registrations.get("githubToken").config, false);
  let html;
  ctx.foundry.applications.api.DialogV2.wait = credentialDialog(mockToken, "save", (options) => { html = options.content; });
  await new (menus.get("sessionCredentials").type)().render();
  assert.match(html, /type="password"/);
  assert.match(html, /NotConfigured/);
  assert.ok(!html.includes(mockToken));
  await ctx.ghApi("/repos/example/content/git/trees/main?recursive=1");
  assert.equal(sent[0].options.headers.Authorization, `Bearer ${mockToken}`);
  const replacement = "mock-replacement-not-a-real-PAT";
  ctx.foundry.applications.api.DialogV2.wait = credentialDialog(replacement, "save", (options) => { html = options.content; });
  await ctx.openCredentialDialog();
  assert.match(html, /GOS.Security.Configured/);
  assert.ok(!html.includes(mockToken));
  await ctx.ghApi("/repos/example/content/git/trees/main?recursive=1");
  assert.equal(sent[1].options.headers.Authorization, `Bearer ${replacement}`);
  ctx.foundry.applications.api.DialogV2.wait = credentialDialog("", "clear");
  await ctx.openCredentialDialog();
  await assert.rejects(ctx.ghApi("/repos/example/content/git/trees/main"), /NoToken/);
  assert.equal(sent.length, 2);
  assert.deepEqual(writes, [["git-object-sync", "githubToken", ""]]);
  assert.ok(!JSON.stringify(messages).includes(mockToken));
  assert.ok(!JSON.stringify(writes).includes(replacement));
  assert.equal(ctx.token, undefined);
  assert.equal(ctx.sessionCredentials, undefined);
});

test("GM startup clears only the legacy setting, once per page, without reading it", async () => {
  const { ctx, lifecycle, persisted, writes } = securityHarness();
  await lifecycle.get("ready")();
  await ctx.openCredentialDialog();
  await ctx.openCredentialDialog();
  assert.equal(persisted.get("githubToken"), "");
  assert.equal(persisted.get("githubRepo"), "example/content");
  assert.equal(persisted.get("githubBranch"), "main");
  assert.deepEqual(writes, [["git-object-sync", "githubToken", ""]]);
  const api = ctx.game.modules.get("git-object-sync").api;
  assert.ok(api.exportDocuments);
  assert.ok(!JSON.stringify(api).includes(mockToken));
  assert.equal(api.token, undefined);
  assert.equal(api.getToken, undefined);
});

test("players receive no public API and cannot enter credentials, migrate, or invoke any saved public operation", async () => {
  let fetches = 0;
  const { ctx, lifecycle, writes, menus } = securityHarness(async () => { fetches++; return Response.json({}); });
  await lifecycle.get("ready")();
  const savedAPI = ctx.game.modules.get("git-object-sync").api;
  ctx.game.modules.get("git-object-sync").api = undefined;
  ctx.game.user = { id: "player", isGM: false, role: 1 };
  writes.length = 0;
  await lifecycle.get("ready")();
  assert.equal(ctx.game.modules.get("git-object-sync").api, undefined);
  for (const operation of Object.values(savedAPI)) {
    await assert.rejects(operation(), /GMOnly/);
  }
  await assert.rejects(ctx.ghApi("/repos/example/content/git/trees/main"), /GMOnly/);
  await assert.rejects(ctx.openCredentialDialog(), /GMOnly/);
  await new (menus.get("sessionCredentials").type)().render();
  assert.equal(fetches, 0);
  assert.deepEqual(writes, []);
});

test("migration failure blocks credentials and operations and never reports the underlying exception", async () => {
  let fetches = 0;
  let prompts = 0;
  const { ctx, lifecycle, messages } = securityHarness(async () => { fetches++; return Response.json({}); });
  ctx.game.settings.set = async () => { throw new Error(mockToken); };
  ctx.foundry.applications.api.DialogV2.wait = async () => { prompts++; };
  await lifecycle.get("ready")();
  assert.equal(ctx.game.modules.get("git-object-sync").api, undefined);
  await assert.rejects(ctx.exportDocuments([]), /MigrationFailed/);
  await assert.rejects(ctx.importDataDoc("Item", {}), /MigrationFailed/);
  await assert.rejects(ctx.openCredentialDialog(), /MigrationFailed/);
  assert.equal(fetches, 0);
  assert.equal(prompts, 0);
  assert.deepEqual(messages, ["GOS.Security.MigrationFailed"]);
});

test("an operation waits for migration and shares one missing-token prompt across concurrent operations", async () => {
  const { ctx } = securityHarness(async () => Response.json({ tree: [] }));
  let finishMigration;
  ctx.game.settings.set = () => new Promise((resolve) => { finishMigration = resolve; });
  let prompts = 0;
  ctx.foundry.applications.api.DialogV2.wait = credentialDialog(mockToken, "save", () => { prompts++; });
  const a = ctx.listImportEntries("Item");
  const b = ctx.listImportEntries("Actor");
  assert.equal(prompts, 0);
  finishMigration();
  await Promise.all([a, b]);
  assert.equal(prompts, 1);
});

test("pagehide discards the token and a newly loaded module requires a fresh prompt", async () => {
  const first = securityHarness();
  await first.ctx.openCredentialDialog();
  first.events.get("pagehide")();
  await assert.rejects(first.ctx.ghApi("/repos/example/content/git/trees/main"), /NoToken/);
  const second = securityHarness(async () => Response.json({ tree: [] }));
  let prompts = 0;
  second.ctx.foundry.applications.api.DialogV2.wait = credentialDialog(mockToken, "save", () => { prompts++; });
  await assert.rejects(second.ctx.ghApi("/repos/example/content/git/trees/main"), /NoToken/);
  await second.ctx.listImportEntries("Item");
  assert.equal(prompts, 1);
});

test("cancelling the missing-token prompt or submitting an empty token sends no requests", async () => {
  let fetches = 0;
  const { ctx } = securityHarness(async () => { fetches++; return Response.json({}); });
  ctx.foundry.applications.api.DialogV2.wait = credentialDialog("", "cancel");
  await assert.rejects(ctx.listImportEntries("Item"), /NoToken/);
  ctx.foundry.applications.api.DialogV2.wait = credentialDialog("", "save");
  await assert.rejects(ctx.listImportEntries("Item"), /InvalidToken/);
  assert.equal(fetches, 0);
});

test("authenticated transport is repository-bound, HTTPS-only and never follows redirects or sends browser credentials", async () => {
  const sent = [];
  const { ctx } = securityHarness(async (url, options) => {
    sent.push({ url, options });
    return Response.json({});
  });
  await ctx.openCredentialDialog();
  for (const path of [
    "https://evil.invalid/", "//evil.invalid/", "@evil.invalid/",
    "/repos/other/repo/git/trees/main", "/repos/example/content/../../../user",
    "/repos/example/content/git/trees/../../user",
    "/repos/example/content/git/trees/main#fragment",
    "/repos/example/content/git/trees/main?access_token=mock",
    "/repos/example/content/git/trees/%2E%2E"
  ]) {
    await assert.rejects(ctx.ghApi(path), /InvalidEndpoint/);
  }
  await assert.rejects(ctx.ghApi("/repos/example/content/git/trees/main", { method: "DELETE" }), /InvalidEndpoint/);
  assert.equal(sent.length, 0);
  await ctx.ghApi("/repos/example/content/git/trees/main?recursive=1");
  assert.equal(sent[0].url, "https://api.github.com/repos/example/content/git/trees/main?recursive=1");
  assert.equal(sent[0].options.redirect, "error");
  assert.equal(sent[0].options.credentials, "omit");
  assert.ok(!sent[0].url.includes(mockToken));
  assert.ok(!sent[0].options.body);
});

test("HTTP bodies, fetch exceptions and JSON parser errors cannot leak a credential", async () => {
  const { ctx, messages } = securityHarness();
  await ctx.openCredentialDialog();
  for (const fetch of [
    async () => new Response(mockToken, { status: 401 }),
    async () => { throw new Error(mockToken); },
    async () => new Response(mockToken, { status: 200 }),
    async () => ({ ok: true, redirected: true })
  ]) {
    ctx.fetch = fetch;
    await assert.rejects(ctx.ghApi("/repos/example/content/git/trees/main"), (error) => {
      assert.ok(!String(error).includes(mockToken));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.ok(!JSON.stringify(messages).includes(mockToken));
});

test("clearing a token aborts an in-flight request and rejects queued requests", async () => {
  let started;
  let finish;
  let signal;
  const pending = new Promise((resolve) => { started = resolve; });
  const { ctx } = securityHarness((url, options) => {
    signal = options.signal;
    started();
    return new Promise((resolve) => { finish = resolve; });
  });
  await ctx.openCredentialDialog();
  const request = ctx.ghApi("/repos/example/content/git/trees/main");
  await pending;
  ctx.foundry.applications.api.DialogV2.wait = credentialDialog("", "clear");
  await ctx.openCredentialDialog();
  assert.equal(signal.aborted, true);
  finish(Response.json({}));
  await assert.rejects(request, /NoToken/);
  await assert.rejects(ctx.ghApi("/repos/example/content/git/trees/main"), /NoToken/);
});

test("losing GM permissions while a request is pending blocks its result and subsequent requests", async () => {
  let finish;
  let started;
  const pending = new Promise((resolve) => { started = resolve; });
  const { ctx } = securityHarness(() => {
    started();
    return new Promise((resolve) => { finish = resolve; });
  });
  await ctx.openCredentialDialog();
  const request = ctx.ghApi("/repos/example/content/git/trees/main");
  await pending;
  ctx.game.user.isGM = false;
  finish(Response.json({}));
  await assert.rejects(request, /GMOnly/);
  await assert.rejects(ctx.ghApi("/repos/example/content/git/trees/main"), /GMOnly/);
});

test("authenticated GM import restores assets without forwarding the PAT to file APIs or exported data", async () => {
  const data = { _id: id, name: "Rope", img: "Item/rope.png", _stats: { systemId: "test-system" } };
  const calls = [];
  const { ctx, persisted, messages, writes } = securityHarness(async (url, options) => {
    calls.push({ url, options });
    assert.equal(new URL(url).origin, "https://api.github.com");
    assert.equal(options.headers.Authorization, `Bearer ${mockToken}`);
    return Response.json({ content: Buffer.from(url.endsWith("/doc-sha") ? JSON.stringify(data) : "mock-image").toString("base64") });
  });
  persisted.set("syncAssets", true);
  ctx.game.system = { id: "test-system" };
  ctx.game.release = { generation: 13 };
  ctx.game.items = new Map();
  ctx.foundry.utils.getProperty = (obj, path) => path.split(".").reduce((value, key) => value?.[key], obj);
  let created;
  ctx.foundry.utils.getDocumentClass = () => ({ create: async (doc) => { created = doc; } });
  const uploads = [];
  ctx.File = class File { constructor(parts, name) { this.name = name; } };
  ctx.foundry.applications.apps = { FilePicker: { implementation: {
    createDirectory: async (...args) => uploads.push(args),
    upload: async (...args) => uploads.push(args)
  } } };
  const result = await ctx.importValue("Item", oldPath,
    new Map([[oldPath, "doc-sha"], ["assets/Item/rope.png", "asset-sha"]]),
    { folderMode: "none", assetPrefix: "worlds/test/custom" });
  assert.equal(result, "created");
  assert.equal(created.img, "worlds/test/custom/rope.png");
  assert.equal(calls.length, 2);
  const json = ctx.buildExportJson({
    documentName: "Item", id, name: created.name, toObject: () => structuredClone(created)
  }, true, true).json;
  for (const output of [JSON.stringify(uploads), json, JSON.stringify(writes), JSON.stringify(messages)]) {
    assert.ok(!output.includes(mockToken));
  }
  ctx.fetch = async (url, options) => {
    assert.equal(url, "https://assets.invalid/rope.png");
    assert.equal(options?.headers?.Authorization, undefined);
    return new Response("mock-image");
  };
  await ctx.fetchBytes("https://assets.invalid/rope.png");
});

test("an unauthorized HTTP response never triggers repository initialization writes", async () => {
  const methods = [];
  const { ctx } = securityHarness(async (url, options) => {
    methods.push(options.method);
    return new Response(mockToken, { status: 401 });
  });
  await assert.rejects(ctx.exportDocuments([item("Rope")]), /GitHub 401/);
  assert.deepEqual(methods, ["GET"]);
});

test("missing GM identity fails closed before migration, prompts or requests", async () => {
  let fetches = 0;
  const { ctx, writes } = securityHarness(async () => { fetches++; return Response.json({}); });
  ctx.game.user = undefined;
  await assert.rejects(ctx.listImportEntries("Item"), /GMOnly/);
  await assert.rejects(ctx.openCredentialDialog(), /GMOnly/);
  assert.deepEqual(writes, []);
  assert.equal(fetches, 0);
});

test("a credential dialog opened by a GM cannot save after that user loses GM permissions", async () => {
  const { ctx } = securityHarness();
  await ctx.openCredentialDialog();
  ctx.foundry.applications.api.DialogV2.wait = async (options) => {
    const input = { value: "mock-replacement-not-a-real-PAT" };
    const dialog = { element: { querySelector: () => input } };
    options.render(null, dialog);
    ctx.game.user.isGM = false;
    assert.throws(() => options.buttons[0].callback(null, null, dialog), /GMOnly/);
    assert.equal(input.value, "");
    options.close();
  };
  await ctx.openCredentialDialog();
  ctx.game.user.isGM = true;
  await assert.rejects(ctx.ghApi("/repos/example/content/git/trees/main"), /NoToken/);
});
