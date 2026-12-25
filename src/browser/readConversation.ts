import type { ChatGptTabSummary, LiveChromeEndpoint } from "./liveTabs.js";
import { connectToExistingChatGptTab, listChatGptTargets } from "./liveTabs.js";
import {
  assertRetainedConversationReady,
  assertRetainedConversationUrl,
  readAssistantSnapshot,
} from "./actions/assistantResponse.js";
import { extractStableConversationIdFromUrl } from "./conversationUrl.js";
import { buildConversationTurnListExpression } from "./conversationTurns.js";

export interface ConversationRead extends ChatGptTabSummary {
  browserWSEndpoint?: string;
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
      if (text) messages.push({ role, text });
    }
    return messages;
  })()`;
}

/** Read only: match an existing page, without navigation, clipboard clicks or prompts. */
export async function readChatGptConversation(
  url: string,
  endpoint: LiveChromeEndpoint,
  preferredTargetId?: string,
): Promise<ConversationRead> {
  const parsed = new URL(url);
  const id = extractStableConversationIdFromUrl(parsed.pathname);
  if (
    parsed.protocol !== "https:" ||
    !["chatgpt.com", "chat.openai.com"].includes(parsed.hostname) ||
    !id
  ) {
    throw new Error("An HTTPS ChatGPT conversation URL is required.");
  }
  const targets = (await listChatGptTargets(endpoint)).filter(
    (target) => extractStableConversationIdFromUrl(target.url ?? "") === id,
  );
  const target =
    targets.find((target) => (target.targetId ?? target.id) === preferredTargetId) ?? targets[0];
  const targetId = target?.targetId ?? target?.id;
  if (!targetId)
    throw new Error("No open tab matches this conversation URL in the configured Chrome profile.");
  const { client, tab } = await connectToExistingChatGptTab({ ...endpoint, ref: targetId });
  try {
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
    return {
      ...tab,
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
