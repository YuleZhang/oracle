import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { loadUserConfig } from "../../src/config.js";
import { executeConversation } from "../../src/cli/conversation.js";
import { createRemoteServer } from "../../src/remote/server.js";
import type { ConversationRead } from "../../src/browser/readConversation.js";

vi.mock("../../src/config.js", () => ({ loadUserConfig: vi.fn() }));
const url = "https://chatgpt.com/c/cli-task";
const snapshot = {
  url,
  completionVerified: true,
  lastAssistantText: "answer",
  messages: [{ role: "assistant", text: "answer" }],
  targetId: "page",
  port: 9223,
} as ConversationRead;
const runBrowser = vi.fn();
const readConversation = vi.fn();
let server: Awaited<ReturnType<typeof createRemoteServer>>;

beforeEach(async () => {
  vi.resetAllMocks();
  server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "cli-test", logger: () => {} },
    { runBrowser, readConversation },
  );
  vi.mocked(loadUserConfig).mockResolvedValue({
    path: "test-config",
    paths: [],
    loaded: true,
    config: { browser: { remoteHost: `127.0.0.1:${server.port}`, remoteToken: "cli-test" } },
  });
  readConversation.mockResolvedValue(snapshot);
  runBrowser.mockResolvedValue({ answerText: "reply", answerMarkdown: "reply" });
});
afterEach(async () => {
  await server.close();
});

test("omitting a prompt reads via the configured bridge without invoking browser send", async () => {
  expect((await executeConversation(url)).conversation?.messages).toEqual(snapshot.messages);
  expect(runBrowser).not.toHaveBeenCalled();
});

test("a prompt replies in the URL-selected conversation through the same bridge", async () => {
  expect((await executeConversation(url, { prompt: "continue" })).answerText).toBe("reply");
  expect(runBrowser).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: "continue",
      config: expect.objectContaining({
        resumeConversationUrl: url,
        browserTabRef: "page",
        modelStrategy: "current",
      }),
    }),
  );
});

test("an empty explicit prompt cannot silently turn into a read", async () => {
  await expect(executeConversation(url, { prompt: " " })).rejects.toThrow();
  expect(readConversation).not.toHaveBeenCalled();
  expect(runBrowser).not.toHaveBeenCalled();
});

test.each([
  { prompt: "reply", close: true },
  { generateImage: "image.png", close: true },
])("close refuses combined mutations before contacting the bridge: %j", async (options) => {
  await expect(executeConversation(url, options)).rejects.toThrow("--close cannot");
  expect(readConversation).not.toHaveBeenCalled();
  expect(runBrowser).not.toHaveBeenCalled();
});
