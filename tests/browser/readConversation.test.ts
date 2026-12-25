import { beforeEach, expect, test, vi } from "vitest";
import {
  readChatGptConversation,
  buildReadConversationHistoryExpression,
  closeChatGptConversation,
} from "../../src/browser/readConversation.js";
import {
  listChatGptTargets,
  connectToExistingChatGptTab,
  openChatGptTarget,
} from "../../src/browser/liveTabs.js";
import {
  assertRetainedConversationReady,
  assertRetainedConversationUrl,
  readAssistantSnapshot,
  readCompletedImageSignature,
} from "../../src/browser/actions/assistantResponse.js";

import { connectToRemoteChromeTarget } from "../../src/browser/chromeLifecycle.js";
import { waitForResumedConversationHydration } from "../../src/browser/actions/navigation.js";
import {
  readAssistantGeneratedImages,
  saveChatGptGeneratedImages,
  validateSavedGeneratedImages,
} from "../../src/browser/chatgptImages.js";
vi.mock("../../src/browser/chromeLifecycle.js", () => ({ connectToRemoteChromeTarget: vi.fn() }));
vi.mock("../../src/browser/actions/navigation.js", () => ({
  waitForResumedConversationHydration: vi.fn(),
}));
vi.mock("../../src/browser/chatgptImages.js", () => ({
  readAssistantGeneratedImages: vi.fn(),
  saveChatGptGeneratedImages: vi.fn(),
  validateSavedGeneratedImages: vi.fn(),
}));

vi.mock("../../src/browser/liveTabs.js", () => ({
  listChatGptTargets: vi.fn(),
  openChatGptTarget: vi.fn(),
  connectToExistingChatGptTab: vi.fn(),
}));
vi.mock("../../src/browser/actions/assistantResponse.js", () => ({
  assertRetainedConversationReady: vi.fn(),
  assertRetainedConversationUrl: vi.fn(),
  readAssistantSnapshot: vi.fn(),
  readCompletedImageSignature: vi.fn(),
}));

const url = "https://chatgpt.com/g/project/c/task-one";
const close = vi.fn();
const evaluate = vi.fn();
const endpoint = { host: "127.0.0.1", port: 9223 };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readAssistantGeneratedImages).mockResolvedValue([]);
  vi.mocked(validateSavedGeneratedImages).mockResolvedValue(true);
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
  await expect(
    readChatGptConversation("https://chatgpt.com/c/missing", endpoint, undefined, {
      recover: false,
    }),
  ).rejects.toThrow("No open tab");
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

test("missing history opens exactly one dedicated page without a prompt and records ownership before hydration", async () => {
  vi.mocked(listChatGptTargets).mockResolvedValue([]);
  vi.mocked(openChatGptTarget).mockResolvedValue("right");
  const recoveryClose = vi.fn();
  const onCreated = vi.fn();
  vi.mocked(connectToRemoteChromeTarget).mockResolvedValue({
    client: { Runtime: { enable: vi.fn(), evaluate: async () => ({ result: { value: true } }) } },
    close: recoveryClose,
  } as unknown as Awaited<ReturnType<typeof connectToRemoteChromeTarget>>);
  const result = await readChatGptConversation(url, endpoint, undefined, {
    noFocus: true,
    onCreated,
  });
  expect(openChatGptTarget).toHaveBeenCalledExactlyOnceWith({ ...endpoint, url, background: true });
  expect(onCreated).toHaveBeenCalledWith(
    expect.objectContaining({ targetId: "right", claimId: expect.any(String) }),
  );
  expect(waitForResumedConversationHydration).toHaveBeenCalledWith(
    expect.anything(),
    30_000,
    expect.any(Function),
    expect.objectContaining({ requirePromptReady: false, expectedConversationUrl: url }),
  );
  expect(result.ownedTarget?.targetId).toBe("right");
  expect(recoveryClose).toHaveBeenCalledOnce();
});

test("failed hydration preserves the new page and reports its ownership without retrying creation", async () => {
  vi.mocked(listChatGptTargets).mockResolvedValue([]);
  vi.mocked(openChatGptTarget).mockResolvedValue("new");
  const recoveryClose = vi.fn();
  const onCreated = vi.fn();
  vi.mocked(connectToRemoteChromeTarget).mockResolvedValue({
    client: { Runtime: { enable: vi.fn() } },
    close: recoveryClose,
  } as unknown as Awaited<ReturnType<typeof connectToRemoteChromeTarget>>);
  vi.mocked(waitForResumedConversationHydration).mockRejectedValue(new Error("not hydrated"));
  await expect(readChatGptConversation(url, endpoint, undefined, { onCreated })).rejects.toThrow(
    "not hydrated",
  );
  expect(onCreated).toHaveBeenCalledOnce();
  expect(openChatGptTarget).toHaveBeenCalledOnce();
  expect(recoveryClose).toHaveBeenCalledOnce();
});

test("reads and saves verified image-only replies without submitting a prompt", async () => {
  vi.mocked(readAssistantSnapshot).mockResolvedValue({ text: "answer", turnIndex: 1 });
  const images = [
    { url: "https://chatgpt.com/backend-api/estuary/content?id=file_1", fileId: "file_1" },
  ];
  vi.mocked(readAssistantGeneratedImages).mockResolvedValue(images);
  vi.mocked(readCompletedImageSignature).mockResolvedValue("file_1:complete");
  vi.mocked(saveChatGptGeneratedImages).mockResolvedValue({
    saved: true,
    imageCount: 1,
    errors: [],
    savedImages: [{ kind: "image", path: "host-image.png", url: images[0].url, fileId: "file_1" }],
  });
  const result = await readChatGptConversation(url, endpoint, undefined, {
    imageOutputPath: "saved.png",
  });
  expect(result.completionVerified).toBe(true);
  expect(result.savedImages).toHaveLength(1);
  expect(saveChatGptGeneratedImages).toHaveBeenCalledWith(
    expect.objectContaining({ outputPath: "saved.png", images }),
  );
  expect(assertRetainedConversationReady).toHaveBeenLastCalledWith(
    expect.anything(),
    url,
    "answer",
    "file_1:complete",
  );
  vi.mocked(assertRetainedConversationReady)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("Response changed during download"));
  expect(
    await readChatGptConversation(url, endpoint, undefined, {
      imageOutputPath: "saved.png",
    }),
  ).toMatchObject({
    completionVerified: false,
    completionReason: "Response changed during download",
  });
});

test("does not save images whose completion is unverified", async () => {
  vi.mocked(readAssistantSnapshot).mockResolvedValue({ text: "answer", turnIndex: 1 });
  vi.mocked(readAssistantGeneratedImages).mockResolvedValue([{ url: "image" }]);
  vi.mocked(readCompletedImageSignature).mockResolvedValue(null);
  await expect(
    readChatGptConversation(url, endpoint, undefined, { imageOutputPath: "saved.png" }),
  ).rejects.toThrow("No completed");
  expect(saveChatGptGeneratedImages).not.toHaveBeenCalled();
});

function closeFixture() {
  const owned = { ...endpoint, targetId: "right", claimId: "owner" };
  const observed = {
    targetId: "right",
    completionVerified: true,
    lastAssistantText: "answer",
  } as Awaited<ReturnType<typeof readChatGptConversation>>;
  const closeTarget = vi.fn(async () => ({ success: true }));
  const getTargets = vi.fn(async () => ({ targetInfos: [{ type: "page", targetId: "user-tab" }] }));
  const createTarget = vi.fn(async () => ({ targetId: "blank-tab" }));
  const runtime = {
    evaluate: vi.fn(async (_params: { expression: string; returnByValue?: boolean }) => ({
      result: { value: true },
    })),
  };
  vi.mocked(connectToRemoteChromeTarget).mockResolvedValue({
    client: {
      Runtime: runtime,
      Target: {
        getTargets,
        createTarget,
        closeTarget,
      },
    },
    close: vi.fn(),
  } as unknown as Awaited<ReturnType<typeof connectToRemoteChromeTarget>>);
  return { owned, observed, closeTarget, runtime, getTargets, createTarget };
}

test("closing the last owned page keeps the shared Chrome window alive", async () => {
  const { owned, observed, closeTarget, getTargets, createTarget } = closeFixture();
  getTargets.mockResolvedValue({ targetInfos: [{ type: "page", targetId: owned.targetId }] });
  await closeChatGptConversation(url, owned, observed, [], true);
  expect(createTarget).toHaveBeenCalledExactlyOnceWith({ url: "about:blank", background: true });
  expect(closeTarget).toHaveBeenCalledExactlyOnceWith({ targetId: owned.targetId });
});

test("failed Chrome close rolls back the retirement reservation", async () => {
  const { owned, observed, closeTarget, runtime } = closeFixture();
  closeTarget.mockResolvedValue({ success: false });
  await expect(closeChatGptConversation(url, owned, observed)).rejects.toThrow("did not confirm");
  expect(runtime.evaluate).toHaveBeenCalledTimes(2);
  expect(runtime.evaluate.mock.calls[1]?.[0]).toEqual({
    expression: expect.stringContaining('"owner"'),
  });
});

test("keeps the conversation when generation resumes while preserving the Chrome window", async () => {
  const { owned, observed, closeTarget, getTargets, createTarget } = closeFixture();
  getTargets.mockResolvedValue({ targetInfos: [{ type: "page", targetId: owned.targetId }] });
  createTarget.mockImplementation(async () => {
    vi.mocked(assertRetainedConversationReady).mockRejectedValue(new Error("generation resumed"));
    return { targetId: "blank-tab" };
  });
  await expect(closeChatGptConversation(url, owned, observed)).rejects.toThrow(
    "generation resumed",
  );
  expect(closeTarget).not.toHaveBeenCalled();
});

test("close verifies ownership and completion then closes only the owned target", async () => {
  const { owned, observed, closeTarget } = closeFixture();
  await closeChatGptConversation(url, owned, observed);
  expect(assertRetainedConversationReady).toHaveBeenCalledWith(
    expect.anything(),
    url,
    "answer",
    undefined,
  );
  expect(closeTarget).toHaveBeenCalledExactlyOnceWith({ targetId: "right" });
});

test.each(["different-target", "incomplete", "changed-claim", "unsaved-images"])(
  "close preserves the page on %s",
  async (reason) => {
    const { owned, observed, closeTarget, runtime } = closeFixture();
    if (reason === "different-target") observed.targetId = "other";
    if (reason === "incomplete") observed.completionVerified = false;
    if (reason === "changed-claim")
      runtime.evaluate.mockResolvedValue({ result: { value: false } });
    if (reason === "unsaved-images") {
      observed.images = [{ url: "image" }];
      vi.mocked(validateSavedGeneratedImages).mockResolvedValue(false);
    }
    await expect(closeChatGptConversation(url, owned, observed)).rejects.toThrow();
    expect(closeTarget).not.toHaveBeenCalled();
  },
);
