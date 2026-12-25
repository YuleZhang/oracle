import { expect, test, vi } from "vitest";
import { createRemoteServer } from "../../src/remote/server.js";
import { createRemoteBrowserExecutor } from "../../src/remote/client.js";
import type { ConversationRead } from "../../src/browser/readConversation.js";
import type { BrowserRunOptions } from "../../src/browser/types.js";

const url = "https://chatgpt.com/g/project/c/retained-thread";
const result = {
  answerText: "complete answer",
  answerMarkdown: "complete answer",
  tookMs: 1,
  answerTokens: 2,
  answerChars: 15,
  tabUrl: url,
  chromeTargetId: "host-owned-target",
  chromeHost: "127.0.0.1",
  chromePort: 9223,
};

const snapshot = {
  url,
  targetId: result.chromeTargetId,
  host: result.chromeHost,
  port: result.chromePort,
  conversationId: "retained-thread",
  completionVerified: true,
  lastAssistantText: result.answerText,
  lastUserText: "first",
  lastUserSnippet: "first",
  lastAssistantMarkdown: null,
  lastAssistantSnippet: result.answerText,
  title: "test",
  currentModelLabel: "",
  stopExists: false,
  sendExists: true,
  promptReady: true,
  loginButtonExists: false,
  authenticated: true,
  assistantCount: 1,
  assistantFollowsLatestUser: true,
  focused: false,
  visibilityState: "hidden",
  fingerprint: "test",
  state: "completed",
  historyScope: "rendered",
  messages: [{ role: "assistant", text: result.answerText }],
} satisfies ConversationRead;

test("bridge reuses only its retained target and keeps it open across requests", async () => {
  const calls: BrowserRunOptions[] = [];
  const server = await createRemoteServer(
    {
      host: "127.0.0.1",
      port: 0,
      token: "reuse-test",
      logger: () => {},
      browserConfig: { remoteChrome: { host: "127.0.0.1", port: 9223 } },
    },
    {
      readConversation: async () => snapshot,
      runBrowser: async (options) => {
        calls.push(options);
        await options.runtimeHintCb?.(result);
        return result;
      },
    },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "reuse-test",
  });
  try {
    await execute({ prompt: "first", config: { browserTabRef: "injected-target" } });
    await execute({
      prompt: "follow-up",
      config: { resumeConversationUrl: url, browserTabRef: "injected-target" },
    });
    await execute({ prompt: "third", config: { url } });
    expect(calls).toHaveLength(3);
    expect(calls[0].config?.browserTabRef).toBeUndefined();
    for (const call of calls.slice(1)) {
      expect(call.config).toMatchObject({
        browserTabRef: "host-owned-target",
        keepBrowser: true,
        archiveConversations: "never",
      });
      expect(call.reuseConversationTab).toEqual({ previousAnswerText: "complete answer" });
      expect(call.closeOwnedTabOnComplete).toBe(false);
      expect(call.closeOwnedTabOnCancel).toBe(false);
    }
  } finally {
    await server.close();
  }
});

test("bridge blocks another prompt after an ambiguous send without opening another tab", async () => {
  const runBrowser = vi.fn(async (options: BrowserRunOptions) => {
    await options.runtimeHintCb?.(result);
    if (options.prompt !== "first") throw new Error("Prompt did not appear before timeout");
    return result;
  });
  const server = await createRemoteServer(
    {
      host: "127.0.0.1",
      port: 0,
      token: "failed-test",
      logger: () => {},
    },
    { runBrowser, readConversation: async () => snapshot },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "failed-test",
  });
  try {
    await execute({ prompt: "first" });
    await expect(
      execute({ prompt: "follow-up", config: { resumeConversationUrl: url } }),
    ).rejects.toThrow("Prompt did not appear");
    await expect(
      execute({ prompt: "retry", config: { resumeConversationUrl: url } }),
    ).rejects.toThrow("incomplete or ambiguous");
    expect(runBrowser).toHaveBeenCalledTimes(2);
  } finally {
    await server.close();
  }
});

test("concurrent admission still refuses two runs on the same retained conversation", async () => {
  let finish: (() => void) | undefined;
  const runBrowser = vi.fn(async (options: BrowserRunOptions) => {
    await options.runtimeHintCb?.(result);
    if (options.prompt === "follow-up")
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    return result;
  });
  const server = await createRemoteServer(
    {
      host: "127.0.0.1",
      port: 0,
      token: "concurrent-test",
      logger: () => {},
      maxConcurrentRuns: 2,
    },
    { runBrowser, readConversation: async () => snapshot },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "concurrent-test",
  });
  let pending: Promise<unknown> | undefined;
  try {
    await execute({ prompt: "first" });
    pending = execute({ prompt: "follow-up", config: { resumeConversationUrl: url } });
    await vi.waitFor(() => expect(finish).toBeDefined());
    await expect(
      execute({ prompt: "conflicting follow-up", config: { resumeConversationUrl: url } }),
    ).rejects.toThrow("active run");
    expect(runBrowser).toHaveBeenCalledTimes(2);
  } finally {
    finish?.();
    await pending;
    await server.close();
  }
});

test("read and reply use the same URL after a service restart without a retained entry", async () => {
  const runBrowser = vi.fn(async (_options: BrowserRunOptions) => result);
  const readConversation = vi.fn(async () => snapshot);
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "url-test", logger: () => {} },
    { runBrowser, readConversation },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "url-test",
  });
  try {
    const read = await execute({
      operation: "read",
      prompt: "",
      config: { resumeConversationUrl: url },
    });
    expect(read.conversation?.messages).toEqual(snapshot.messages);
    expect(read.conversation?.completionVerified).toBe(true);
    expect(read.conversation?.port).toBeUndefined();
    expect(runBrowser).not.toHaveBeenCalled();
    await execute({ prompt: "reply", config: { resumeConversationUrl: url } });
    expect(runBrowser.mock.calls[0]?.[0]).toMatchObject({
      config: { browserTabRef: snapshot.targetId },
      reuseConversationTab: { previousAnswerText: snapshot.lastAssistantText },
    });
  } finally {
    await server.close();
  }
});

test("an ambiguous run can be read without resending; verified read enables the next reply", async () => {
  const runBrowser = vi.fn(async (options: BrowserRunOptions) => {
    await options.runtimeHintCb?.(result);
    if (options.prompt === "uncertain") throw new Error("send uncertain");
    return result;
  });
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "recover-test", logger: () => {} },
    { runBrowser, readConversation: async () => snapshot },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "recover-test",
  });
  try {
    await expect(
      execute({ prompt: "uncertain", config: { resumeConversationUrl: url } }),
    ).rejects.toThrow("send uncertain");
    const read = await execute({
      operation: "read",
      prompt: "",
      config: { resumeConversationUrl: url },
    });
    expect(read.conversation?.completionVerified).toBe(true);
    expect(runBrowser).toHaveBeenCalledTimes(1);
    await execute({ prompt: "next", config: { resumeConversationUrl: url } });
    expect(runBrowser).toHaveBeenCalledTimes(2);
  } finally {
    await server.close();
  }
});

test("unfinished replies remain readable but cannot receive another prompt", async () => {
  const runBrowser = vi.fn();
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "running-test", logger: () => {} },
    {
      runBrowser,
      readConversation: async () => ({ ...snapshot, completionVerified: false, state: "running" }),
    },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "running-test",
  });
  try {
    const read = await execute({
      operation: "read",
      prompt: "",
      config: { resumeConversationUrl: url },
    });
    expect(read.conversation?.completionVerified).toBe(false);
    await expect(
      execute({ prompt: "too early", config: { resumeConversationUrl: url } }),
    ).rejects.toThrow("incomplete or ambiguous");
    expect(runBrowser).not.toHaveBeenCalled();
  } finally {
    await server.close();
  }
});

test("different project conversations resolve to their own pages", async () => {
  const secondUrl = "https://chatgpt.com/g/different-project/c/second-task";
  const runBrowser = vi.fn(async (options: BrowserRunOptions) => ({
    ...result,
    tabUrl: options.config?.resumeConversationUrl ?? undefined,
    chromeTargetId: options.config?.browserTabRef ?? undefined,
  }));
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "tasks-test", logger: () => {} },
    {
      runBrowser,
      readConversation: async (requested) =>
        requested === url
          ? snapshot
          : {
              ...snapshot,
              url: secondUrl,
              conversationId: "second-task",
              targetId: "second-task-target",
            },
    },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "tasks-test",
  });
  try {
    for (const requested of [url, secondUrl, url])
      await execute({ prompt: "continue task", config: { resumeConversationUrl: requested } });
    expect(runBrowser.mock.calls.map(([call]) => call.config?.browserTabRef)).toEqual([
      snapshot.targetId,
      "second-task-target",
      snapshot.targetId,
    ]);
  } finally {
    await server.close();
  }
});
