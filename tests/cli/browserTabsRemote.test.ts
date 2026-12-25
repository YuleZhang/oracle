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
    sessionsDir: () => "/home_more/zhangyu/temp/oracle-pr1-review/sessions",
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
  await liveTailSessionBrowserOutput("test");
  expect(executeConversation).toHaveBeenCalledOnce();
});

test("does not silently ignore a local target override in bridge mode", async () => {
  await expect(
    harvestSessionBrowserOutput("test", { browserTabRef: "local-target" }),
  ).rejects.toThrow("oracle conversation");
  expect(executeConversation).not.toHaveBeenCalled();
});
