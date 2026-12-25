import { afterEach, expect, test, vi } from "vitest";
import fs from "node:fs/promises";
import { readCompletedImageSignature } from "../../src/browser/actions/assistantResponse.js";
import { validateSavedGeneratedImages } from "../../src/browser/chatgptImages.js";
import type { ChromeClient } from "../../src/browser/types.js";

afterEach(() => vi.restoreAllMocks());

test.each(["ready", "loading", "zero-size", "busy", "no-download", "superseded"])(
  "image completion evidence: %s",
  async (state) => {
    const img = {
      src: "https://chatgpt.com/backend-api/estuary/content?id=file_1",
      complete: state !== "loading",
      naturalWidth: state === "zero-size" ? 0 : 64,
      naturalHeight: 64,
    };
    const button = {
      disabled: false,
      getAttribute: (name: string) => (name === "aria-label" ? "下载图片" : null),
      getClientRects: () => [1],
      textContent: "",
    };
    const turn = {
      querySelector: () => (state === "busy" ? {} : null),
      querySelectorAll: (selector: string) =>
        selector === "img" ? [img] : state === "no-download" ? [] : [button],
    };
    const document = {
      querySelectorAll: () => (state === "superseded" ? [{}, turn, {}] : [{}, turn]),
    };
    const Runtime = {
      evaluate: async ({ expression }: { expression: string }) => ({
        result: { value: Function("document", "URL", `return ${expression}`)(document, URL) },
      }),
    } as unknown as ChromeClient["Runtime"];
    expect(await readCompletedImageSignature(Runtime, 1)).toBe(
      state === "ready" ? '[["file_1",64,64]]' : null,
    );
  },
);

test("saved-image validation requires matching files, image bytes and expected size", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=",
    "base64",
  );
  vi.spyOn(fs, "readFile").mockResolvedValue(png);
  const images = [
    { url: "https://chatgpt.com/backend-api/estuary/content?id=file_1", fileId: "file_1" },
  ];
  const saved = [
    { ...images[0], kind: "image" as const, path: "host-image.png", sizeBytes: png.length },
  ];
  expect(await validateSavedGeneratedImages(images, saved)).toBe(true);
  expect(await validateSavedGeneratedImages(images, [])).toBe(false);
  expect(await validateSavedGeneratedImages(images, [{ ...saved[0], fileId: "file_2" }])).toBe(
    false,
  );
  expect(
    await validateSavedGeneratedImages(images, [{ ...saved[0], sizeBytes: png.length + 10 }]),
  ).toBe(false);
  vi.mocked(fs.readFile).mockResolvedValue(Buffer.from("not an image"));
  expect(await validateSavedGeneratedImages(images, saved)).toBe(false);
});
