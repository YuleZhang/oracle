import { beforeEach, expect, test, vi } from "vitest";
import {
  readChatGptConversation,
  buildReadConversationHistoryExpression,
} from "../../src/browser/readConversation.js";
import { listChatGptTargets, connectToExistingChatGptTab } from "../../src/browser/liveTabs.js";
import {
  assertRetainedConversationReady,
  assertRetainedConversationUrl,
  readAssistantSnapshot,
} from "../../src/browser/actions/assistantResponse.js";

vi.mock("../../src/browser/liveTabs.js", () => ({
  listChatGptTargets: vi.fn(),
  connectToExistingChatGptTab: vi.fn(),
}));
vi.mock("../../src/browser/actions/assistantResponse.js", () => ({
  assertRetainedConversationReady: vi.fn(),
  assertRetainedConversationUrl: vi.fn(),
  readAssistantSnapshot: vi.fn(),
}));

const url = "https://chatgpt.com/g/project/c/task-one";
const close = vi.fn();
const evaluate = vi.fn();
const endpoint = { host: "127.0.0.1", port: 9223 };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(listChatGptTargets).mockResolvedValue([
    { id: "wrong", url: "https://chatgpt.com/c/task-two" },
    { id: "right", url },
  ]);
  vi.mocked(connectToExistingChatGptTab).mockResolvedValue({
    client: { Runtime: { evaluate }, close },
    tab: { targetId: "right", url, lastAssistantText: "answer" },
  } as unknown as Awaited<ReturnType<typeof connectToExistingChatGptTab>>);
  vi.mocked(readAssistantSnapshot).mockResolvedValue({ text: "answer" });
  evaluate.mockResolvedValue({ result: { value: [{ role: "assistant", text: "answer" }] } });
});

test("reads the matching conversation after restart without navigating or sending", async () => {
  const result = await readChatGptConversation(url, endpoint, "wrong");
  expect(connectToExistingChatGptTab).toHaveBeenCalledWith({ ...endpoint, ref: "right" });
  expect(result.completionVerified).toBe(true);
  expect(result.messages).toEqual([{ role: "assistant", text: "answer" }]);
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledOnce();
});

test("reports an unfinished response without treating the read as completion", async () => {
  vi.mocked(assertRetainedConversationReady).mockRejectedValue(new Error("still generating"));
  const result = await readChatGptConversation(url, endpoint);
  expect(result).toMatchObject({
    completionVerified: false,
    state: "running",
    completionReason: "still generating",
  });
});

test("revokes completion if output changes during history capture", async () => {
  vi.mocked(readAssistantSnapshot).mockResolvedValue({ text: "answer plus streamed details" });
  expect(await readChatGptConversation(url, endpoint)).toMatchObject({ completionVerified: false });
});

test("revokes completion when the answer disappears during capture", async () => {
  vi.mocked(readAssistantSnapshot).mockResolvedValue(null);
  expect(await readChatGptConversation(url, endpoint)).toMatchObject({ completionVerified: false });
});

test("revokes completion if a new user turn appears during capture", async () => {
  evaluate.mockResolvedValue({ result: { value: [{ role: "user", text: "new request" }] } });
  expect(await readChatGptConversation(url, endpoint)).toMatchObject({ completionVerified: false });
});

test("does not follow a tab that moved to another conversation", async () => {
  vi.mocked(assertRetainedConversationUrl).mockRejectedValue(new Error("moved"));
  await expect(readChatGptConversation(url, endpoint)).rejects.toThrow("moved");
  expect(evaluate).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

test("does not substitute an unrelated tab when the conversation is missing", async () => {
  await expect(readChatGptConversation("https://chatgpt.com/c/missing", endpoint)).rejects.toThrow(
    "No open tab",
  );
  expect(connectToExistingChatGptTab).not.toHaveBeenCalled();
});

test.each([
  "http://chatgpt.com/c/id",
  "https://chatgpt.com.evil.test/c/id",
  "https://chatgpt.com/g/project",
])("rejects invalid URL %s before connecting", async (value) => {
  await expect(readChatGptConversation(value, endpoint)).rejects.toThrow();
  expect(listChatGptTargets).not.toHaveBeenCalled();
});

test("history preserves roles and ignores nested duplicate message containers", () => {
  const child = {
    getAttribute: (key: string) => (key === "data-message-author-role" ? "assistant" : null),
    innerText: "answer",
  };
  const assistant = {
    ...child,
    querySelectorAll: () => [child],
    contains: (node: unknown) => node === child,
  };
  const user = {
    getAttribute: (key: string) => (key === "data-message-author-role" ? "user" : null),
    innerText: "question",
    querySelectorAll: () => [],
    contains: () => false,
  };
  const document = { querySelectorAll: () => [user, assistant] };
  expect(
    Function("document", `return ${buildReadConversationHistoryExpression()}`)(document),
  ).toEqual([
    { role: "user", text: "question" },
    { role: "assistant", text: "answer" },
  ]);
});
