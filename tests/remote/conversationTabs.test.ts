import { expect, test } from "vitest";
import { ConversationTabs, conversationKey } from "../../src/remote/conversationTabs.js";

const url = "https://chatgpt.com/g/project/c/thread-one";
const runtime = { tabUrl: url, chromeTargetId: "owned-target", chromePort: 9223 };

test("retains the host target across completed follow-ups and project URL aliases", () => {
  const tabs = new ConversationTabs();
  const initial = tabs.acquire();
  initial.remember(runtime);
  expect(() => tabs.acquire(url)).toThrow("active run");
  initial.remember(runtime, true, "first answer");
  initial.release();
  const resumed = tabs.acquire("https://chatgpt.com/c/thread-one");
  expect(resumed.target).toMatchObject({ ...runtime, answerText: "first answer" });
  resumed.remember(runtime, true, "second answer");
  resumed.release();
  expect(tabs.acquire(url).target?.answerText).toBe("second answer");
});

test("failed or ambiguous runs cannot be automatically resubmitted", () => {
  const tabs = new ConversationTabs();
  const initial = tabs.acquire();
  initial.remember(runtime, true, "answer");
  initial.release();
  tabs.acquire(url).release(); // follow-up fails before reporting a completed capture
  expect(() => tabs.acquire(url)).toThrow("incomplete or ambiguous");
});

test("retains the confirmed image signature for the next follow-up", () => {
  const tabs = new ConversationTabs();
  const initial = tabs.acquire();
  initial.remember(runtime, true, "Generated image.", undefined, "image-one");
  initial.release();
  const resumed = tabs.acquire(url);
  expect(resumed.target?.imageSignature).toBe("image-one");
  resumed.release();
});

test("defers unknown conversations to live lookup and retains incomplete initial runs", () => {
  const tabs = new ConversationTabs();
  const unknown = tabs.acquire(url);
  expect(unknown.target).toBeUndefined();
  unknown.release();
  const initial = tabs.acquire();
  initial.remember(runtime);
  initial.release();
  expect(() => tabs.acquire(url)).toThrow("incomplete or ambiguous");
});

test.each([
  "https://chatgpt.com.evil.test/c/id",
  "http://chatgpt.com/c/id",
  "https://chatgpt.com/g/project",
  "https://chatgpt.com/c/WEB:transient",
])("rejects invalid conversation identity %s", (value) => {
  expect(() => conversationKey(value)).toThrow();
});

test("different conversations can run independently", () => {
  const tabs = new ConversationTabs();
  const first = tabs.acquire();
  const second = tabs.acquire();
  first.remember(runtime, true, "one");
  second.remember(
    { ...runtime, tabUrl: "https://chatgpt.com/c/thread-two", chromeTargetId: "other" },
    true,
    "two",
  );
  first.release();
  second.release();
  expect(tabs.acquire(url).target?.chromeTargetId).toBe("owned-target");
  expect(tabs.acquire("https://chatgpt.com/c/thread-two").target?.chromeTargetId).toBe("other");
});
