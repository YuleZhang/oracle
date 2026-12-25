import { expect, test, vi } from "vitest";
import { createRemoteServer } from "../../src/remote/server.js";
import { createRemoteBrowserExecutor } from "../../src/remote/client.js";
import type { ConversationRead } from "../../src/browser/readConversation.js";
import type { BrowserRunOptions } from "../../src/browser/types.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setOracleHomeDirOverrideForTest } from "../../src/oracleHome.js";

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

test("reading completed images transfers files and retains host ownership for cleanup", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "oracle-conversation-image-"));
  setOracleHomeDirOverrideForTest(home);
  const output = path.join(home, "client-image.png");
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
    "base64",
  );
  const owned = {
    host: "127.0.0.1",
    port: 9223,
    targetId: snapshot.targetId,
    claimId: "host-secret-claim",
  };
  const image = {
    url: "https://chatgpt.com/backend-api/estuary/content?id=file_image",
    fileId: "file_image",
  };
  let savedImages: NonNullable<ConversationRead["savedImages"]> = [];
  const closeConversation = vi.fn(async () => {});
  const runBrowser = vi.fn();
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "image-read", logger: () => {} },
    {
      runBrowser,
      closeConversation,
      readConversation: async (_url, _target, options) => {
        if (options?.imageOutputPath) {
          await mkdir(path.dirname(options.imageOutputPath), { recursive: true });
          await writeFile(options.imageOutputPath, bytes);
          savedImages = [
            {
              ...image,
              kind: "image",
              path: options.imageOutputPath,
              mimeType: "image/png",
              sizeBytes: bytes.length,
            },
          ];
        }
        return {
          ...snapshot,
          images: [image],
          imageSignature: "file_image:complete",
          ownedTarget: owned,
          savedImages,
        };
      },
    },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "image-read",
  });
  try {
    const read = await execute({
      operation: "read",
      prompt: "",
      config: { resumeConversationUrl: url },
      generateImagePath: output,
    });
    expect(read.conversation?.completionVerified).toBe(true);
    expect(read.savedImages?.[0]?.path).toBe(output);
    expect(await readFile(output)).toEqual(bytes);
    expect(JSON.stringify(read)).not.toContain(savedImages[0].path);
    expect(JSON.stringify(read)).not.toContain(owned.claimId);
    expect(read.conversation?.savedImages).toBeUndefined();
    await execute({ operation: "read", prompt: "", config: { resumeConversationUrl: url } });
    expect(
      (await execute({ operation: "close", prompt: "", config: { resumeConversationUrl: url } }))
        .conversationClosed,
    ).toBe(true);
    expect(closeConversation).toHaveBeenCalledWith(
      url,
      owned,
      expect.anything(),
      savedImages,
      undefined,
    );
    expect(runBrowser).not.toHaveBeenCalled();
  } finally {
    await server.close();
    setOracleHomeDirOverrideForTest(null);
    await rm(home, { recursive: true, force: true });
  }
});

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

test.each(["resumeConversationUrl", "url", "chatgptUrl"] as const)(
  "concurrent admission locks the %s conversation before browser execution",
  async (urlField) => {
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
        execute({ prompt: "conflicting follow-up", config: { [urlField]: url } }),
      ).rejects.toThrow("active run");
      expect(runBrowser).toHaveBeenCalledTimes(2);
    } finally {
      finish?.();
      await pending;
      await server.close();
    }
  },
);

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

test("ownership survives follow-ups and reads until explicit task cleanup", async () => {
  const owned = {
    host: "127.0.0.1",
    port: 9223,
    targetId: result.chromeTargetId,
    claimId: "host-claim",
  };
  const runBrowser = vi.fn(async (options: BrowserRunOptions) => {
    if (options.prompt === "reply")
      expect(options.reuseConversationTab?.ownedTarget).toEqual(owned);
    return { ...result, ownedRecoveryTarget: owned };
  });
  const closeConversation = vi.fn(async () => {});
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "close-test", logger: () => {} },
    { runBrowser, readConversation: async () => snapshot, closeConversation },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "close-test",
  });
  try {
    await execute({ prompt: "first" });
    await execute({ prompt: "reply", config: { resumeConversationUrl: url } });
    const read = await execute({
      operation: "read",
      prompt: "",
      config: { resumeConversationUrl: url },
    });
    expect(read.conversation?.ownedTarget).toBeUndefined();
    expect(closeConversation).not.toHaveBeenCalled();
    const closed = await execute({
      operation: "close",
      prompt: "",
      config: { resumeConversationUrl: url },
    });
    expect(closed.conversationClosed).toBe(true);
    expect(closeConversation).toHaveBeenCalledWith(url, owned, snapshot, undefined, undefined);
    await expect(
      execute({ operation: "close", prompt: "", config: { resumeConversationUrl: url } }),
    ).rejects.toThrow("no ownership record");
    expect(runBrowser).toHaveBeenCalledTimes(2);
  } finally {
    await server.close();
  }
});

test("restored history is owned but an adopted existing tab remains borrowed", async () => {
  const closeConversation = vi.fn(async () => {});
  const owned = {
    host: "127.0.0.1",
    port: 9223,
    targetId: snapshot.targetId,
    claimId: "recovered",
  };
  const readConversation = vi.fn(async () => snapshot as ConversationRead);
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "restore-test", logger: () => {} },
    { runBrowser: vi.fn(), readConversation, closeConversation },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "restore-test",
  });
  try {
    await execute({ operation: "read", prompt: "", config: { resumeConversationUrl: url } });
    await expect(
      execute({ operation: "close", prompt: "", config: { resumeConversationUrl: url } }),
    ).rejects.toThrow("no ownership record");
    readConversation.mockResolvedValueOnce({ ...snapshot, ownedTarget: owned });
    await execute({ operation: "read", prompt: "", config: { resumeConversationUrl: url } });
    await execute({ operation: "close", prompt: "", config: { resumeConversationUrl: url } });
    expect(closeConversation).toHaveBeenCalledOnce();
    expect(readConversation).toHaveBeenLastCalledWith(
      url,
      snapshot.targetId,
      expect.objectContaining({ recover: false }),
      { host: "127.0.0.1", port: 9223, browserWSEndpoint: undefined },
    );
  } finally {
    await server.close();
  }
});

test("a failed cleanup keeps ownership for a later explicit retry", async () => {
  const owned = {
    host: "127.0.0.1",
    port: 9223,
    targetId: snapshot.targetId,
    claimId: "recovered",
  };
  const closeConversation = vi
    .fn()
    .mockRejectedValueOnce(new Error("still generating"))
    .mockResolvedValueOnce(undefined);
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "retry-close", logger: () => {} },
    { readConversation: async () => ({ ...snapshot, ownedTarget: owned }), closeConversation },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "retry-close",
  });
  try {
    await execute({ operation: "read", prompt: "", config: { resumeConversationUrl: url } });
    await expect(
      execute({ operation: "close", prompt: "", config: { resumeConversationUrl: url } }),
    ).rejects.toThrow("still generating");
    expect(
      (await execute({ operation: "close", prompt: "", config: { resumeConversationUrl: url } }))
        .conversationClosed,
    ).toBe(true);
  } finally {
    await server.close();
  }
});

test("image follow-ups compare webpage evidence rather than the exported file notice", async () => {
  const runBrowser = vi.fn(async () => ({
    ...result,
    answerText: "Generated image. Saved to: host/image.png",
    lastAssistantText: "Generated image.",
    lastAssistantImageSignature: "image-one",
  }));
  let imageSnapshot = {
    ...snapshot,
    lastAssistantText: "Generated image.",
    images: [{ url: "image-url" }],
    imageSignature: "image-one",
  };
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "image-continue", logger: () => {} },
    { runBrowser, readConversation: async () => imageSnapshot },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "image-continue",
  });
  try {
    await execute({ prompt: "first" });
    imageSnapshot = { ...imageSnapshot, imageSignature: "image-two" };
    await execute({ prompt: "adjust the image", config: { resumeConversationUrl: url } });
    expect(runBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reuseConversationTab: expect.objectContaining({
          previousAnswerText: "Generated image.",
          previousImageSignature: "image-one",
        }),
      }),
    );
  } finally {
    await server.close();
  }
});

test("multi-turn output keeps the latest assistant text as the retained baseline", async () => {
  const transcript = "## Initial response\n\nfirst\n\n## Follow-up 1\n\nlatest answer";
  const runBrowser = vi.fn(async () => ({
    ...result,
    answerText: transcript,
    answerMarkdown: transcript,
    lastAssistantText: "latest answer",
  }));
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "multi-turn", logger: () => {} },
    { runBrowser, readConversation: async () => snapshot },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "multi-turn",
  });
  try {
    const first = await execute({ prompt: "first" });
    expect(first.answerText).toBe(transcript);
    await execute({ prompt: "next", config: { resumeConversationUrl: url } });
    expect(runBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reuseConversationTab: expect.objectContaining({ previousAnswerText: "latest answer" }),
      }),
    );
  } finally {
    await server.close();
  }
});

test("a requested conversation URL is normalized before retention identity is extracted", async () => {
  const runBrowser = vi.fn(async (options: BrowserRunOptions) => {
    await options.runtimeHintCb?.(result);
    return result;
  });
  const readConversation = vi.fn(async () => snapshot);
  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "normalized-url", logger: () => {} },
    { runBrowser, readConversation },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "normalized-url",
  });
  try {
    await execute({ prompt: "first" });
    await execute({ prompt: "next", config: { chatgptUrl: `${url} ` } });
    expect(readConversation).toHaveBeenCalledOnce();
    expect(readConversation).toHaveBeenCalledWith(url, result.chromeTargetId, expect.anything(), {
      host: "127.0.0.1",
      port: 9223,
      browserWSEndpoint: undefined,
    });
    expect(runBrowser).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reuseConversationTab: expect.objectContaining({ previousAnswerText: result.answerText }),
      }),
    );
  } finally {
    await server.close();
  }
});

test("a swallowed runtime hint lease conflict aborts the current run", async () => {
  let finish: (() => void) | undefined;
  const runBrowser = vi.fn(async (options: BrowserRunOptions) => {
    if (options.prompt === "retained run") {
      await options.runtimeHintCb?.(result);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    } else {
      expect(() => options.runtimeHintCb?.(result)).toThrow("active run");
      expect(options.signal?.aborted).toBe(true);
      return { ...result, tabUrl: undefined };
    }
    return result;
  });
  const server = await createRemoteServer(
    {
      host: "127.0.0.1",
      port: 0,
      token: "hint-conflict",
      logger: () => {},
      maxConcurrentRuns: 2,
    },
    { runBrowser, readConversation: async () => snapshot },
  );
  const execute = createRemoteBrowserExecutor({
    host: `127.0.0.1:${server.port}`,
    token: "hint-conflict",
  });
  let retained: Promise<unknown> | undefined;
  try {
    retained = execute({ prompt: "retained run", config: { resumeConversationUrl: url } });
    await vi.waitFor(() => expect(finish).toBeDefined());
    await expect(execute({ prompt: "conflicting run" })).rejects.toThrow("Browser run cancelled.");
    expect(runBrowser).toHaveBeenCalledTimes(2);
  } finally {
    finish?.();
    await retained;
    await server.close();
  }
});
