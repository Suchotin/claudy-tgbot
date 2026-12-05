import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ProjectStore } from "../src/project-store.js";
import { ProjectToolRuntime } from "../src/project-tools.js";

describe("ProjectToolRuntime", () => {
  let root: string;
  let workspace: string;
  let store: ProjectStore;
  let runtime: ProjectToolRuntime;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "claudy-project-tools-test-"));
    workspace = path.join(root, "claudy-app");
    await mkdir(workspace);
    store = new ProjectStore({
      rootDirectory: path.join(root, "registry"),
      approvedDirectories: [root],
      memoryCharLimit: 80,
    });
    runtime = new ProjectToolRuntime(store);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("registers a project through a native dynamic tool call", async () => {
    runtime = new ProjectToolRuntime(store);
    const result = await runtime.handle({
      threadId: "thread-1",
      turnId: "turn-1",
      callId: "call-1",
      namespace: null,
      tool: "project",
      arguments: {
        action: "create",
        id: "claudy-app",
        name: "Клоди",
        description: "Удобный Telegram-интерфейс для Claude",
        workspace,
      },
    });

    expect(result.success).toBe(true);
    expect(JSON.parse(result.text)).toMatchObject({ success: true, created: true });
    expect(await store.get("claudy-app")).toMatchObject({ name: "Клоди", workspace });
  });

  it("stops memory retries after three failed batches in one turn", async () => {
    await store.create({
      id: "claudy-app",
      name: "Клоди",
      description: "Удобный Telegram-интерфейс для Claude",
      workspace,
    });
    const call = () => runtime.handle({
      threadId: "thread-1",
      turnId: "turn-overflow",
      callId: "call-memory",
      namespace: null,
      tool: "project_memory",
      arguments: {
        project_id: "claudy-app",
        operations: [{ action: "add", content: "Переполнение ".repeat(30) }],
      },
    });

    expect(JSON.parse((await call()).text).done).not.toBe(true);
    expect(JSON.parse((await call()).text).done).not.toBe(true);
    expect(JSON.parse((await call()).text)).toMatchObject({ success: false, done: true });
  });
});
