import { expect, test, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRemoteServer } from "../../src/remote/server.js";
import { createRemoteBrowserExecutor } from "../../src/remote/client.js";
import { browserPromptFingerprint } from "../../src/browser/promptFingerprint.js";
import type { ConversationRead } from "../../src/browser/readConversation.js";
import { setOracleHomeDirOverrideForTest } from "../../src/oracleHome.js";

test.each([
  "valid",
  "generating",
  "different-target",
  "different-prompt",
  "historical-image",
  "partial",
  "invalid-file",
])(
  "image replies validate the completed submitted turn before artifact transfer: %s",
  async (scenario) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "oracle-image-validation-"));
    setOracleHomeDirOverrideForTest(directory);
    const imagePath = path.join(directory, "host.png");
    const outputPath = path.join(directory, "client.png");
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(imagePath, scenario === "invalid-file" ? Buffer.from("invalid") : bytes);
    const url = "https://chatgpt.com/c/image-validation";
    const image = {
      url: "https://chatgpt.com/backend-api/estuary/content?id=file_current",
      fileId: "file_current",
    };
    const savedImages = [
      {
        ...image,
        kind: "image" as const,
        path: imagePath,
        sizeBytes: bytes.length,
        mimeType: "image/png",
      },
    ];
    let sent = false;
    const snapshot = {
      url,
      targetId: "owned-target",
      host: "127.0.0.1",
      port: 9223,
      completionVerified: true,
      lastAssistantText: "Generated image.",
      lastUserText: "generate",
      lastUserMessageId: "submitted-user",
      assistantFollowsLatestUser: true,
      images: [image],
      imageSignature: "current-image",
      state: "completed",
      historyScope: "rendered",
      messages: [],
    } as unknown as ConversationRead;
    const readConversation = vi.fn(async () => {
      if (!sent)
        return {
          ...snapshot,
          images: [],
          imageSignature: undefined,
          lastAssistantText: "previous answer",
        };
      return {
        ...snapshot,
        completionVerified: scenario !== "generating",
        targetId: scenario === "different-target" ? "another-target" : snapshot.targetId,
        lastUserText: scenario === "different-prompt" ? "unrelated prompt" : snapshot.lastUserText,
        images:
          scenario === "historical-image"
            ? []
            : scenario === "partial"
              ? [image, { ...image, fileId: "file_second" }]
              : [image],
      };
    });
    const server = await createRemoteServer(
      { host: "127.0.0.1", port: 0, token: "image-validation", logger: () => {} },
      {
        readConversation,
        runBrowser: async (options) => {
          sent = true;
          const artifactPath = options.generateImagePath!;
          await mkdir(path.dirname(artifactPath), { recursive: true });
          await writeFile(artifactPath, await readFile(imagePath));
          savedImages[0].path = artifactPath;
          return {
            answerText: "Generated image.",
            answerMarkdown: "Generated image.",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 16,
            tabUrl: url,
            chromeTargetId: snapshot.targetId,
            chromeHost: snapshot.host,
            chromePort: snapshot.port,
            submittedPromptHash: browserPromptFingerprint("generate", "submitted-user"),
            generatedImages: [image],
            savedImages,
          };
        },
      },
    );
    const execute = createRemoteBrowserExecutor({
      host: `127.0.0.1:${server.port}`,
      token: "image-validation",
    });
    try {
      const pending = execute({
        prompt: "generate",
        config: { resumeConversationUrl: url },
        generateImagePath: outputPath,
      });
      if (scenario === "valid") {
        expect((await pending).savedImages).toHaveLength(1);
        expect(await readFile(outputPath)).toEqual(bytes);
        expect(readConversation).toHaveBeenLastCalledWith(
          url,
          "owned-target",
          expect.objectContaining({ recover: false }),
          expect.anything(),
        );
      } else {
        await expect(pending).rejects.toThrow("Image reply");
        await expect(readFile(outputPath)).rejects.toThrow();
      }
    } finally {
      await server.close();
      setOracleHomeDirOverrideForTest(null);
      await rm(directory, { recursive: true, force: true });
    }
  },
);
