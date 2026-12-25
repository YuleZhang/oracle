import { afterEach, expect, test, vi } from "vitest";
import {
  assertRetainedConversationReady,
  assertRetainedConversationUrl,
} from "../../src/browser/actions/assistantResponse.js";
import type { ChromeClient } from "../../src/browser/types.js";

const url = "https://chatgpt.com/c/retained-thread";
afterEach(() => vi.useRealTimers());

function page(
  options: {
    text?: string;
    stop?: boolean;
    strong?: boolean;
    known?: boolean;
    complete?: boolean;
    lastIndex?: number;
    href?: string;
    image?: boolean;
    imageReady?: boolean;
  } = {},
) {
  const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
    let value: unknown;
    if (expression.includes("const exportReady"))
      value = options.imageReady ? "image-fingerprint" : null;
    else if (expression === "location.href") value = options.href ?? url;
    else if (expression.endsWith(").length - 1")) value = options.lastIndex ?? 1;
    else if (expression.includes("return readThinkingActivity();"))
      value = options.known === false ? undefined : { strong: options.strong ?? false };
    else if (expression.includes("return isStopControlVisible();")) value = options.stop ?? false;
    else if (expression.includes("const EXPECTED_MESSAGE_ID")) value = options.complete ?? true;
    else if (
      expression.includes("__oracleCurrentTurnCompletionV1") ||
      expression.includes('[role="status"]')
    )
      value = false;
    else
      value = {
        text: options.image ? "Generated image." : (options.text ?? "complete answer"),
        html: options.image ? '<img src="/backend-api/estuary/content?id=file_1">' : undefined,
        messageId: "answer-id",
        turnIndex: 1,
      };
    return { result: { value } };
  });
  return { evaluate } as unknown as ChromeClient["Runtime"];
}

test.each([
  "https://chatgpt.com/c/other-thread",
  "https://chatgpt.com.evil.test/c/retained-thread",
  "about:blank",
])("refuses a moved or unverifiable retained page %s", async (href) => {
  await expect(assertRetainedConversationUrl(page({ href }), url)).rejects.toThrow(
    "refusing to navigate or send",
  );
});

test.each([
  { text: "complete answer with newly streamed details" },
  { stop: true },
  { strong: true },
  { known: false },
  { lastIndex: 2 },
])(
  "refuses incomplete, changed or superseded responses before another send: %j",
  async (options) => {
    await expect(
      assertRetainedConversationReady(page(options), url, "complete answer"),
    ).rejects.toThrow("before following up");
  },
);

test("accepts unchanged completed text only after the completion debounce", async () => {
  vi.useFakeTimers();
  const promise = assertRetainedConversationReady(page(), url, "complete answer");
  await vi.runAllTimersAsync();
  await expect(promise).resolves.toBeUndefined();
});

test.each([
  "Review\nJavaScript\nconst fixed = true;\nHTML\n<pre>code</pre>\nREVIEW_DONE",
  "Review\nconst fixed = true;\n<pre>code</pre>\nREVIEW_DONE",
])("compares code-block answers consistently with raw or cleaned captures", async (previous) => {
  vi.useFakeTimers();
  const text = "Review\nJavaScript\nconst fixed = true;\nHTML\n<pre>code</pre>\nREVIEW_DONE";
  const promise = assertRetainedConversationReady(page({ text }), url, previous);
  await Promise.all([expect(promise).resolves.toBeUndefined(), vi.runAllTimersAsync()]);
});

test("language-label cleanup still refuses a changed code body", async () => {
  await expect(
    assertRetainedConversationReady(
      page({ text: "Review\nJavaScript\nconst fixed = false;\nREVIEW_DONE" }),
      url,
      "Review\nconst fixed = true;\nREVIEW_DONE",
    ),
  ).rejects.toThrow("before following up");
});

test("refuses changed code indentation before another send", async () => {
  vi.useFakeTimers();
  const assertion = expect(
    assertRetainedConversationReady(
      page({ text: "if enabled:\n    foo()\n    bar()" }),
      url,
      "if enabled:\n    foo()\nbar()",
    ),
  ).rejects.toThrow("before following up");
  await vi.runAllTimersAsync();
  await assertion;
});

test.each(["if enabled:\n    foo()\n    bar()", "Python\nif enabled:\n    foo()\n    bar()"])(
  "preserves unchanged code indentation with raw or cleaned captures %j",
  async (previous) => {
    vi.useFakeTimers();
    const promise = assertRetainedConversationReady(
      page({ text: "Python\nif enabled:\n    foo()\n    bar()" }),
      url,
      previous,
    );
    await Promise.all([expect(promise).resolves.toBeUndefined(), vi.runAllTimersAsync()]);
  },
);

test("quiet text without positive completion proof is refused", async () => {
  vi.useFakeTimers();
  const assertion = expect(
    assertRetainedConversationReady(page({ complete: false }), url, "complete answer"),
  ).rejects.toThrow("not confirmed complete");
  await vi.runAllTimersAsync();
  await assertion;
});

test("an image URL alone cannot establish completion", async () => {
  vi.useFakeTimers();
  const assertion = expect(
    assertRetainedConversationReady(page({ image: true }), url, "Generated image."),
  ).rejects.toThrow("not confirmed complete");
  await vi.runAllTimersAsync();
  await assertion;
});

test("image replies require stable positive export evidence before follow-up", async () => {
  vi.useFakeTimers();
  const promise = assertRetainedConversationReady(
    page({ image: true, imageReady: true }),
    url,
    "Generated image.",
    "image-fingerprint",
  );
  await vi.runAllTimersAsync();
  await expect(promise).resolves.toBeUndefined();
});

test("replaced images with unchanged text cannot pass the follow-up guard", async () => {
  vi.useFakeTimers();
  const assertion = expect(
    assertRetainedConversationReady(
      page({ image: true, imageReady: true }),
      url,
      "Generated image.",
      "older-image",
    ),
  ).rejects.toThrow("not confirmed complete");
  await vi.runAllTimersAsync();
  await assertion;
});
