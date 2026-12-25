import { randomUUID } from "node:crypto";
import type { BrowserRecoveryTarget } from "../sessionManager.js";
import type { BrowserGeneratedImage, SavedBrowserImage } from "./types.js";
import { connectToRemoteChromeTarget } from "./chromeLifecycle.js";
import { waitForResumedConversationHydration } from "./actions/navigation.js";
import {
  claimBrowserTarget,
  buildTargetRetirementExpression,
  buildTargetRetirementRollbackExpression,
} from "./targetClaim.js";
import {
  readAssistantGeneratedImages,
  saveChatGptGeneratedImages,
  validateSavedGeneratedImages,
} from "./chatgptImages.js";
import type { ChatGptTabSummary, LiveChromeEndpoint } from "./liveTabs.js";
import { connectToExistingChatGptTab, listChatGptTargets, openChatGptTarget } from "./liveTabs.js";
import {
  assertRetainedConversationReady,
  assertRetainedConversationUrl,
  readAssistantSnapshot,
  readCompletedImageSignature,
} from "./actions/assistantResponse.js";
import { extractStableConversationIdFromUrl } from "./conversationUrl.js";
import { buildConversationTurnListExpression } from "./conversationTurns.js";

export interface ConversationRead extends ChatGptTabSummary {
  browserWSEndpoint?: string;
  ownedTarget?: BrowserRecoveryTarget;
  images?: BrowserGeneratedImage[];
  imageSignature?: string;
  savedImages?: SavedBrowserImage[];
  completionVerified: boolean;
  completionReason?: string;
  historyScope: "rendered";
  messages: Array<{ role: "user" | "assistant"; text: string }>;
}

export function buildReadConversationHistoryExpression(): string {
  return `(() => {
    const roles = '[data-message-author-role], [data-conversation-role], [data-turn="user"], [data-turn="assistant"], [data-content-search-unit-key], [data-chatgpt-search-unit-key]';
    const nodes = (${buildConversationTurnListExpression()}).flatMap(turn => [turn, ...turn.querySelectorAll(roles)]);
    const seen = new Set();
    const messages = [];
    for (const node of nodes) {
      const role = node.getAttribute('data-message-author-role') || node.getAttribute('data-conversation-role') || node.getAttribute('data-turn') || (node.getAttribute('data-content-search-unit-key') || node.getAttribute('data-chatgpt-search-unit-key') || '').split(':').at(-1);
      if (!['user', 'assistant'].includes(role) || seen.has(node)) continue;
      if (Array.from(seen).some(parent => parent.contains(node))) continue;
      seen.add(node);
      const text = (node.innerText || node.textContent || '').trim();
      messages.push({ role, text });
    }
    return messages;
  })()`;
}

/** Recover missing pages by URL; never submit a message during a read. */
export async function readChatGptConversation(
  url: string,
  endpoint: LiveChromeEndpoint,
  preferredTargetId?: string,
  options: {
    recover?: boolean;
    noFocus?: boolean;
    imageOutputPath?: string;
    onCreated?: (target: BrowserRecoveryTarget) => void;
  } = {},
): Promise<ConversationRead> {
  const parsed = new URL(url);
  const id = extractStableConversationIdFromUrl(parsed.pathname);
  if (
    parsed.protocol !== "https:" ||
    !["chatgpt.com", "chat.openai.com"].includes(parsed.hostname) ||
    !id ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    throw new Error("An HTTPS ChatGPT conversation URL is required.");
  }
  const targets = (await listChatGptTargets(endpoint)).filter(
    (target) => extractStableConversationIdFromUrl(target.url ?? "") === id,
  );
  const target =
    targets.find((target) => (target.targetId ?? target.id) === preferredTargetId) ?? targets[0];
  let targetId = target?.targetId ?? target?.id;
  let ownedTarget: BrowserRecoveryTarget | undefined;
  if (!targetId) {
    if (options.recover === false)
      throw new Error(
        "No open tab matches this conversation URL in the configured Chrome profile.",
      );
    targetId = await openChatGptTarget({ ...endpoint, url, background: options.noFocus });
    ownedTarget = {
      host: endpoint.host ?? "127.0.0.1",
      port: endpoint.port ?? 9222,
      browserWSEndpoint: endpoint.browserWSEndpoint,
      targetId,
      claimId: randomUUID(),
    };
    options.onCreated?.(ownedTarget);
    const connection = await connectToRemoteChromeTarget(
      ownedTarget.host,
      ownedTarget.port,
      () => {},
      { ...endpoint, targetId, closeTargetOnDispose: false },
    );
    try {
      await connection.client.Runtime.enable();
      await waitForResumedConversationHydration(connection.client.Runtime, 30_000, () => {}, {
        requirePriorTurns: true,
        requirePromptReady: false,
        expectedConversationUrl: url,
      });
      await claimBrowserTarget(connection.client.Runtime, ownedTarget.claimId!);
    } finally {
      await connection.close();
    }
  }
  const { client, tab } = await connectToExistingChatGptTab({ ...endpoint, ref: targetId });
  try {
    if (tab.targetId !== targetId)
      throw new Error("The selected conversation target changed during attachment.");
    await assertRetainedConversationUrl(client.Runtime, url);
    let completionVerified = false;
    let completionReason: string | undefined;
    try {
      await assertRetainedConversationReady(client.Runtime, url, tab.lastAssistantText);
      completionVerified = true;
    } catch (error) {
      completionReason = error instanceof Error ? error.message : String(error);
    }
    const { result, exceptionDetails } = await client.Runtime.evaluate({
      expression: buildReadConversationHistoryExpression(),
      returnByValue: true,
    });
    if (exceptionDetails || !Array.isArray(result?.value))
      throw new Error("Unable to read conversation history.");
    const latest = await readAssistantSnapshot(client.Runtime, undefined, id);
    const latestText = latest?.text ?? tab.lastAssistantText;
    if (
      !latest ||
      latestText !== tab.lastAssistantText ||
      (tab.lastAssistantTurnIndex !== undefined &&
        latest.turnIndex !== tab.lastAssistantTurnIndex) ||
      result.value.at(-1)?.role !== "assistant"
    ) {
      completionVerified = false;
      completionReason = "Response changed during read.";
    }
    await assertRetainedConversationUrl(client.Runtime, url);
    const turnIndex = latest?.turnIndex;
    const images =
      typeof turnIndex === "number"
        ? await readAssistantGeneratedImages(client.Runtime, turnIndex, id)
        : [];
    const imageSignature =
      images.length && typeof turnIndex === "number"
        ? await readCompletedImageSignature(client.Runtime, turnIndex)
        : null;
    if (images.length && !imageSignature) {
      completionVerified = false;
      completionReason = "Generated images do not yet have verified completion evidence.";
    }
    let savedImages: SavedBrowserImage[] | undefined;
    if (options.imageOutputPath) {
      if (!completionVerified || !images.length)
        throw new Error("No completed generated images are available to save; no prompt was sent.");
      const saved = await saveChatGptGeneratedImages({
        Network: client.Network,
        Runtime: client.Runtime,
        images,
        outputPath: options.imageOutputPath,
      });
      if (!(await validateSavedGeneratedImages(images, saved.savedImages)))
        throw new Error(
          "Generated images were not fully saved and validated; keep the conversation open.",
        );
      savedImages = saved.savedImages;
      try {
        await assertRetainedConversationReady(
          client.Runtime,
          url,
          latestText,
          imageSignature ?? undefined,
        );
      } catch (error) {
        completionVerified = false;
        completionReason = error instanceof Error ? error.message : String(error);
      }
    }
    await assertRetainedConversationUrl(client.Runtime, url);
    return {
      ...tab,
      ownedTarget,
      images,
      imageSignature: imageSignature ?? undefined,
      savedImages,
      browserWSEndpoint: endpoint.browserWSEndpoint,
      lastAssistantText: latestText,
      lastAssistantMarkdown: null,
      completionVerified,
      completionReason,
      state: completionVerified ? "completed" : "running",
      historyScope: "rendered",
      messages: result.value,
    };
  } finally {
    await client.close();
  }
}

/** Close only a host-owned, idle target after its captured artifacts are safe. */
export async function closeChatGptConversation(
  url: string,
  owned: BrowserRecoveryTarget,
  observed: ConversationRead,
  savedImages: SavedBrowserImage[] = [],
  noFocus = false,
): Promise<void> {
  if (!owned.claimId || owned.targetId !== observed.targetId)
    throw new Error("Conversation target ownership could not be verified.");
  if (!observed.completionVerified)
    throw new Error("Conversation is not confirmed complete; its tab was preserved.");
  if (
    observed.images?.length &&
    !(await validateSavedGeneratedImages(observed.images, savedImages))
  ) {
    throw new Error(
      "Save the completed images with oracle conversation <url> --generate-image <path> before closing.",
    );
  }
  const connection = await connectToRemoteChromeTarget(owned.host, owned.port, () => {}, {
    targetId: owned.targetId,
    browserWSEndpoint: owned.browserWSEndpoint,
    closeTargetOnDispose: false,
  });
  const reservation = randomUUID();
  let reserved = false;
  let closed = false;
  try {
    const { Runtime, Target } = connection.client;
    await assertRetainedConversationReady(
      Runtime,
      url,
      observed.lastAssistantText,
      observed.imageSignature,
    );
    const { targetInfos } = await Target.getTargets();
    if (
      !targetInfos.some((target) => target.type === "page" && target.targetId !== owned.targetId)
    ) {
      const replacement = await Target.createTarget({ url: "about:blank", background: noFocus });
      if (!replacement.targetId)
        throw new Error("Unable to preserve the shared Chrome window; its last tab was kept open.");
    }
    await assertRetainedConversationReady(
      Runtime,
      url,
      observed.lastAssistantText,
      observed.imageSignature,
    );
    const { result } = await Runtime.evaluate({
      expression: buildTargetRetirementExpression(
        owned.claimId,
        extractStableConversationIdFromUrl(url)!,
        reservation,
      ),
      returnByValue: true,
    });
    if (result?.value !== true)
      throw new Error("Tab ownership changed or generation resumed; refusing to close.");
    reserved = true;
    await assertRetainedConversationUrl(Runtime, url);
    const response = await Target.closeTarget({ targetId: owned.targetId });
    if (!response.success) throw new Error("Chrome did not confirm closing the conversation tab.");
    closed = true;
  } finally {
    if (reserved && !closed)
      await connection.client.Runtime.evaluate({
        expression: buildTargetRetirementRollbackExpression(owned.claimId, reservation),
      }).catch(() => {});
    await connection.close();
  }
}
