import { beforeEach, expect, test, vi } from "vitest";
import {
  harvestSessionBrowserOutput,
  liveTailSessionBrowserOutput,
} from "../../src/cli/browserTabs.js";
import { executeConversation } from "../../src/cli/conversation.js";
import { persistBrowserHarvest } from "../../src/cli/harvestIntegrity.js";
import { completeOwnedBrowserHarvest } from "../../src/cli/recoveredBrowserHarvest.js";
import { browserPromptFingerprint } from "../../src/browser/promptFingerprint.js";
import { promises as fs } from "node:fs";

const state = vi.hoisted(() => ({ hash: null as string | null | undefined }));
vi.mock("../../src/config.js", () => ({
  loadUserConfig: async () => ({ config: { browser: { remoteHost: "127.0.0.1:9474" } } }),
}));
vi.mock("../../src/sessionStore.js", () => ({
  sessionStore: {
    sessionsDir: () => ".oracle-test-sessions",
    readSession: async () => ({
      id: "test",
      browser: {
        runtime: { tabUrl: "https://chatgpt.com/c/remote-task", submittedPromptHash: state.hash },
      },
    }),
  },
}));
vi.mock("../../src/cli/conversation.js", () => ({ executeConversation: vi.fn() }));
vi.mock("../../src/cli/harvestIntegrity.js", () => ({ persistBrowserHarvest: vi.fn() }));
vi.mock("../../src/cli/recoveredBrowserHarvest.js", () => ({
  completeOwnedBrowserHarvest: vi.fn(),
}));
vi.mock("../../src/browser/liveTabs.js", async (original) => ({
  ...(await original<typeof import("../../src/browser/liveTabs.js")>()),
  harvestChatGptTab: () => {
    throw new Error("must not connect to local CDP");
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.hash = null;
  vi.mocked(executeConversation).mockResolvedValue({
    answerMarkdown: "answer",
    conversation: {
      completionVerified: true,
      state: "completed",
      lastAssistantText: "answer",
      lastUserText: "question",
      lastUserMessageId: "user-id",
      assistantFollowsLatestUser: true,
    },
  } as Awaited<ReturnType<typeof executeConversation>>);
});

test.each([null, undefined, "wrong-hash"])(
  "reads ambiguous/legacy/mismatched sessions without declaring the original request complete: %s",
  async (hash) => {
    state.hash = hash;
    await harvestSessionBrowserOutput("test", { quietOutput: true });
    expect(executeConversation).toHaveBeenCalledWith("https://chatgpt.com/c/remote-task");
    expect(persistBrowserHarvest).not.toHaveBeenCalled();
    expect(completeOwnedBrowserHarvest).not.toHaveBeenCalled();
  },
);

test("only persists a verified response paired with the recorded submitted prompt", async () => {
  state.hash = browserPromptFingerprint("question", "user-id");
  await harvestSessionBrowserOutput("test", { quietOutput: true });
  expect(persistBrowserHarvest).toHaveBeenCalledOnce();
  expect(completeOwnedBrowserHarvest).not.toHaveBeenCalled();
});

test.each([null, undefined, "wrong-hash"])(
  "never overwrites session output with an unverified turn: %s",
  async (hash) => {
    state.hash = hash;
    const write = vi.spyOn(fs, "writeFile").mockResolvedValue();
    try {
      await expect(
        harvestSessionBrowserOutput("test", { quietOutput: true, writeOutputPath: "review.md" }),
      ).rejects.toThrow("Cannot write unverified session output");
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  },
);

test("writes output only after verifying the completed session turn", async () => {
  state.hash = browserPromptFingerprint("question", "user-id");
  const write = vi.spyOn(fs, "writeFile").mockResolvedValue();
  try {
    await harvestSessionBrowserOutput("test", { quietOutput: true, writeOutputPath: "review.md" });
    expect(write).toHaveBeenCalledWith(expect.stringContaining("review.md"), "answer", "utf8");
  } finally {
    write.mockRestore();
  }
});

test("live reads use the bridge rather than another CDP tunnel", async () => {
  state.hash = browserPromptFingerprint("question", "user-id");
  await liveTailSessionBrowserOutput("test");
  expect(executeConversation).toHaveBeenCalledOnce();
});

test("live polling continues while the answer changes beyond the stall threshold", async () => {
  vi.useFakeTimers();
  const write = vi.spyOn(fs, "writeFile").mockResolvedValue();
  state.hash = browserPromptFingerprint("question", "user-id");
  const original = await executeConversation("https://chatgpt.com/c/remote-task");
  let reads = 0;
  vi.mocked(executeConversation).mockImplementation(async () => {
    reads++;
    return {
      ...original,
      conversation: {
        ...original.conversation!,
        lastAssistantText: `answer ${reads}`,
        completionVerified: reads === 5,
        state: reads === 5 ? "completed" : "running",
      },
    };
  });
  try {
    const pending = liveTailSessionBrowserOutput("test", {
      stallThresholdMs: 3000,
      writeOutputPath: "review.md",
    });
    await vi.runAllTimersAsync();
    expect((await pending).state).toBe("completed");
    expect(reads).toBe(5);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("review.md"),
      "answer 5",
      "utf8",
    );
  } finally {
    write.mockRestore();
    vi.useRealTimers();
  }
});

test("live polling bounds retries while the bridge remains busy", async () => {
  vi.useFakeTimers();
  vi.mocked(executeConversation).mockRejectedValue(new Error("busy"));
  try {
    const pending = liveTailSessionBrowserOutput("test", { stallThresholdMs: 3000 });
    const assertion = expect(pending).rejects.toThrow("busy");
    await vi.runAllTimersAsync();
    await assertion;
    expect(executeConversation).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  "busy",
  "queue_full",
  "This conversation already has an active run; wait before following up.",
])("live polling retries transient read failure: %s", async (message) => {
  vi.useFakeTimers();
  state.hash = browserPromptFingerprint("question", "user-id");
  vi.mocked(executeConversation).mockRejectedValueOnce(new Error(message));
  try {
    const pending = liveTailSessionBrowserOutput("test");
    const assertion = expect(pending).resolves.toMatchObject({ state: "completed" });
    await vi.runAllTimersAsync();
    await assertion;
    expect(executeConversation).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test("live polling reports a stalled answer only after its content stops changing", async () => {
  vi.useFakeTimers();
  const original = await executeConversation("https://chatgpt.com/c/remote-task");
  vi.mocked(executeConversation).mockResolvedValue({
    ...original,
    conversation: {
      ...original.conversation!,
      completionVerified: false,
      state: "running",
    },
  });
  try {
    const pending = liveTailSessionBrowserOutput("test", { stallThresholdMs: 3000 });
    await vi.runAllTimersAsync();
    expect((await pending).state).toBe("stalled");
  } finally {
    vi.useRealTimers();
  }
});

test("live polling rejects a completed response belonging to a different session turn", async () => {
  state.hash = "wrong-hash";
  await expect(liveTailSessionBrowserOutput("test")).rejects.toThrow("session");
});

test.each([1, 2])(
  "live polling uses the fingerprint persisted by completed read %s",
  async (persistAt) => {
    vi.useFakeTimers();
    const original = await executeConversation("https://chatgpt.com/c/remote-task");
    const write = vi.spyOn(fs, "writeFile").mockResolvedValue();
    let reads = 0;
    vi.mocked(executeConversation).mockImplementation(async () => {
      if (++reads === persistAt) state.hash = browserPromptFingerprint("question", "user-id");
      return original;
    });
    try {
      const pending = liveTailSessionBrowserOutput("test", {
        stallThresholdMs: 3000,
        writeOutputPath: "review.md",
      });
      const assertion = expect(pending).resolves.toMatchObject({ state: "completed" });
      await vi.runAllTimersAsync();
      await assertion;
      expect(write).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("review.md"),
        "answer",
        "utf8",
      );
      expect(reads).toBe(persistAt);
    } finally {
      write.mockRestore();
      vi.useRealTimers();
    }
  },
);

test("live polling bounds the wait for a missing submitted fingerprint", async () => {
  vi.useFakeTimers();
  try {
    const pending = liveTailSessionBrowserOutput("test", { stallThresholdMs: 3000 });
    const assertion = expect(pending).rejects.toThrow("session");
    await vi.runAllTimersAsync();
    await assertion;
    expect(executeConversation).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

test("live polling does not retry authentication failures", async () => {
  vi.mocked(executeConversation).mockRejectedValueOnce(new Error("unauthorized"));
  await expect(liveTailSessionBrowserOutput("test")).rejects.toThrow("unauthorized");
  expect(executeConversation).toHaveBeenCalledOnce();
});

test("does not silently ignore a local target override in bridge mode", async () => {
  await expect(
    harvestSessionBrowserOutput("test", { browserTabRef: "local-target" }),
  ).rejects.toThrow("oracle conversation");
  expect(executeConversation).not.toHaveBeenCalled();
});
