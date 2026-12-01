import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import plugin from "../index.js";
import tui from "../tui.js";

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "council-v2-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const agents = new Map();
  const commands = new Map();
  const hooks = {};
  const tools = new Map();
  const parent = { id: "parent", model: { providerID: "test", id: "model" }, location: { directory }, permissions: [] };
  const sessions = new Map([[parent.id, parent]]);
  const prompts = [];
  const model = { id: "model", providerID: "test", enabled: true, type: "chat" };
  const ctx = {
    options: { maxAdvisors: 2 },
    agent: {
      transform: async (fn) => fn({
        get: (id) => agents.get(id),
        update: (id, update) => {
          const agent = { id, name: id, permissions: [] };
          update(agent);
          agents.set(id, agent);
        },
      }),
      list: async () => ({ data: [...agents.values()] }),
    },
    command: { transform: async (fn) => fn({ add: (command) => commands.set(command.name, command) }) },
    model: { default: async () => ({ data: model }), list: async () => ({ data: [model] }) },
    tool: {
      transform: async (fn) => fn({ add: (tool) => tools.set(tool.name, tool) }),
      hook: async (name, fn) => { hooks[name] = fn; },
      list: async () => [{ id: "council_ask" }, { id: "read" }, { id: "write" }],
    },
    session: {
      hook: async (name, fn) => { hooks[name] = fn; },
      get: async ({ sessionID }) => sessions.get(sessionID),
      create: async (input) => {
        const child = { ...input, id: `child-${sessions.size}`, outcome: "succeeded" };
        sessions.set(child.id, child);
        return child;
      },
      prompt: async (input) => { prompts.push(input); },
      wait: async () => {},
      context: async ({ sessionID }) => sessionID === "parent"
        ? [{ id: "message", type: "assistant", model: parent.model }]
        : [{ type: "assistant", content: [{ type: "text", text: "Independent recommendation" }] }],
    },
  };
  await plugin.setup(ctx);
  return { ctx, hooks, agents, commands, tools, sessions, prompts };
}

test("V2 registers the advisor, commands and tool; council runs parallel read-only child sessions", async (t) => {
  const { agents, commands, tools, sessions, prompts, hooks } = await fixture(t);
  assert.equal(agents.get("council-advisor").mode, "subagent");
  assert.equal(commands.size, 5);
  const result = await tools.get("council_ask").execute({ mode: "arch", question: "Choose a data structure." }, {
    sessionID: "parent", messageID: "message", agent: "build", signal: new AbortController().signal, progress: async () => {},
  });
  assert.match(result.content, /Advisors: 2\/2 completed/);
  assert.equal(prompts.length, 2);
  for (const child of [...sessions.values()].slice(1)) {
    assert.equal(child.parentID, "parent");
    assert.deepEqual(child.model, { providerID: "test", id: "model" });
    assert.ok(child.permissions.some((rule) => rule.action === "write" && rule.effect === "deny"));
    const event = { sessionID: child.id, agent: child.agent, tools: { read: {}, write: {}, council_ask: {}, execute: {} }, system: [], messages: [] };
    await hooks.context(event);
    assert.deepEqual(Object.keys(event.tools), ["read"]);
    await assert.rejects(hooks["execute.before"]({ sessionID: child.id, agent: child.agent, tool: "write" }), /read-only/);
  }
});

test("V2 commands preserve visible input, preserve attachment offsets, and expand model context", async (t) => {
  const { hooks, commands, prompts } = await fixture(t);
  await commands.get("council-review").execute({
    sessionID: "parent", delivery: "queue", prompt: {
      text: "Review @main.js",
      files: [{ uri: "file:///main.js", mention: { start: 7, end: 15, text: "@main.js" } }],
    },
  });
  const admission = prompts[0];
  assert.equal(admission.text, "/council-review Review @main.js");
  assert.equal(admission.delivery, "queue");
  assert.equal(admission.files[0].mention.start, 23);
  const event = {
    sessionID: "parent", agent: "build", tools: { council_ask: {} }, system: [],
    messages: [{ role: "user", metadata: admission.metadata, content: [{ type: "text", text: admission.text }] }],
  };
  await hooks.context(event);
  assert.match(event.messages[0].content[0].text, /Call the `council_ask` tool with mode `review`/);
  assert.match(event.system[0].text, /OpenCode Council proactive policy/);
});

test("V2 TUI registers council settings and opens the native select dialog", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "council-tui-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const layers = [];
  const dialogs = [];
  const cleanup = tui.setup({
    options: {}, location: { directory },
    keymap: { layer: (factory) => layers.push(factory) },
    ui: { toast: { show() {} }, dialog: { set() {}, select: async (input) => { dialogs.push(input); } } },
  });
  await layers[0]().commands[0].run();
  assert.equal(dialogs[0].title, "Council settings");
  assert.ok(dialogs[0].options.some((option) => option.value === "models"));
  cleanup();
});
