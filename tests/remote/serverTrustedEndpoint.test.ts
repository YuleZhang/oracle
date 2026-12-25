import { expect, test, vi } from "vitest";
import { createRemoteServer } from "../../src/remote/server.js";
import { createRemoteBrowserExecutor } from "../../src/remote/client.js";
import { readChatGptConversation } from "../../src/browser/readConversation.js";
import { readDevToolsPort } from "../../src/browser/profileState.js";
import { resolveAttachRunningConnection } from "../../src/browser/attachRunning.js";

vi.mock("../../src/browser/attachRunning.js", () => ({ resolveAttachRunningConnection: vi.fn() }));

vi.mock("../../src/browser/readConversation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/browser/readConversation.js")>()),
  readChatGptConversation: vi.fn(),
}));

vi.mock("../../src/browser/profileState.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/browser/profileState.js")>()),
  readDevToolsPort: vi.fn(async () => 9222),
}));

test.each([false, true])(
  "retained reads resolve the live endpoint with attachRunning=%s",
  async (attachRunning) => {
    vi.clearAllMocks();
    const currentEndpoint = {
      host: "127.0.0.1",
      port: 9333,
      browserWSEndpoint: "ws://127.0.0.1:9333/devtools/browser/restarted",
      profileRoot: null,
    };
    vi.mocked(resolveAttachRunningConnection).mockResolvedValue(currentEndpoint);
    const url = "https://chatgpt.com/c/trusted-runtime";
    vi.mocked(readChatGptConversation).mockResolvedValue({
      url,
      targetId: "retained-target",
      host: "127.0.0.1",
      port: 9333,
      completionVerified: true,
      lastAssistantText: "answer",
      lastAssistantMarkdown: null,
      lastUserText: "prompt",
      lastUserSnippet: "prompt",
      lastAssistantSnippet: "answer",
      title: "",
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
      fingerprint: "",
      state: "completed",
      historyScope: "rendered",
      messages: [{ role: "assistant", text: "answer" }],
    });
    const server = await createRemoteServer(
      {
        host: "127.0.0.1",
        port: 0,
        token: "trusted-endpoint",
        logger: () => {},
        browserConfig: { attachRunning },
      },
      {
        runBrowser: async () => ({
          answerText: "answer",
          answerMarkdown: "answer",
          tookMs: 1,
          answerTokens: 1,
          answerChars: 6,
          tabUrl: url,
          chromeTargetId: "retained-target",
          chromeHost: "127.0.0.1",
          chromePort: 9333,
          chromeBrowserWSEndpoint: "ws://127.0.0.1:9333/devtools/browser/trusted",
        }),
      },
    );
    const execute = createRemoteBrowserExecutor({
      host: `127.0.0.1:${server.port}`,
      token: "trusted-endpoint",
    });
    try {
      await execute({ prompt: "first" });
      await execute({ operation: "read", prompt: "", config: { resumeConversationUrl: url } });
      expect(readChatGptConversation).toHaveBeenCalledWith(
        url,
        attachRunning
          ? currentEndpoint
          : {
              host: "127.0.0.1",
              port: 9333,
              browserWSEndpoint: "ws://127.0.0.1:9333/devtools/browser/trusted",
            },
        "retained-target",
        expect.objectContaining({ recover: true }),
      );
      expect(readDevToolsPort).not.toHaveBeenCalled();
      expect(resolveAttachRunningConnection).toHaveBeenCalledTimes(attachRunning ? 1 : 0);
    } finally {
      await server.close();
    }
  },
);
