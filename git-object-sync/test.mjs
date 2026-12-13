import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("./scripts/main.js", import.meta.url), "utf8");

function loadModule(fetch, hooks = { once() {} }) {
  const context = createContext({
    Hooks: hooks,
    game: {
      i18n: { format: (key) => key },
      settings: { get: (_, key) => ({ githubRepo: "example/content", githubToken: "test" })[key] }
    },
    foundry: { utils: { setProperty: (data, path, value) => {
      const keys = path.split(".");
      const prop = keys.pop();
      const target = keys.reduce((obj, key) => (obj[key] ??= {}), data);
      target[prop] = value;
    } } },
    TextEncoder, TextDecoder, atob, crypto: webcrypto, fetch,
    setTimeout: (callback) => callback()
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
  ctx.game.settings.get = (_, key) => ({ githubRepo: "example/content", githubToken: "test", overwriteImport: true })[key];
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
  ctx.game.packs = new Map([["world.gear", {}]]);
  ctx.foundry.documents = { collections: { CompendiumCollection: { createCompendium: async (data) => data } } };
  const pack = await ctx.createImportTargetPack("Item", { slugify: () => "gear" });
  assert.equal(pack.name, "gear-2");
  assert.equal(pack.type, "Item");
});

test("export status compares a renamed item to its original path", async () => {
  const { buildExportJson, gitBlobSha1, indexExportPaths, exportDeltaStatus } = loadModule(async () =>
    Response.json({ content: Buffer.from(prior.json).toString("base64") })
  );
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
  const { gitBlobSha1, indexExportPaths, exportDeltaStatus, documentContentStatus } = loadModule(async () =>
    Response.json({ content: Buffer.from(raw).toString("base64") })
  );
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
  const { exportDocument } = loadModule(async (url, { method, body }) => {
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
  await exportDocument(item("New name"));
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
