import type { BrowserRuntimeMetadata } from "../sessionManager.js";
import { extractStableConversationIdFromUrl } from "../browser/conversationUrl.js";

export function conversationKey(url: string): string {
  const parsed = new URL(url);
  const id = extractStableConversationIdFromUrl(parsed.pathname);
  if (
    parsed.protocol !== "https:" ||
    !["chatgpt.com", "chat.openai.com"].includes(parsed.hostname) ||
    !id
  ) {
    throw new Error("Conversation tab reuse requires an HTTPS ChatGPT conversation URL.");
  }
  return id;
}

/** Conversation locks and capture cache. Live Chrome remains the source of truth. */
export class ConversationTabs {
  private readonly tabs = new Map<
    string,
    { runtime: BrowserRuntimeMetadata; ready: boolean; answerText: string }
  >();
  private readonly active = new Set<string>();

  acquire(url?: string | null, operation: "read" | "send" = "send") {
    const held = new Set<string>();
    const claim = (id: string) => {
      if (held.has(id)) return;
      if (this.active.has(id))
        throw new Error("This conversation already has an active run; wait before following up.");
      this.active.add(id);
      held.add(id);
    };
    let target: (BrowserRuntimeMetadata & { answerText: string }) | undefined;
    if (url) {
      const id = conversationKey(url);
      if (this.active.has(id))
        throw new Error("This conversation already has an active run; wait before following up.");
      const entry = this.tabs.get(id);
      if (entry && !entry.ready && operation === "send")
        throw new Error(
          "The previous conversation run is incomplete or ambiguous; read the conversation before submitting another prompt.",
        );
      claim(id);
      if (entry) {
        target = { ...entry.runtime, answerText: entry.answerText };
        if (operation === "send") entry.ready = false;
      }
    }
    return {
      target,
      remember: (runtime: BrowserRuntimeMetadata, ready = false, answerText = "") => {
        if (!runtime.tabUrl || !runtime.chromeTargetId || !runtime.chromePort) return;
        let id: string;
        try {
          id = conversationKey(runtime.tabUrl);
        } catch {
          return;
        }
        claim(id);
        this.tabs.set(id, { runtime: { ...runtime }, ready, answerText });
      },
      release: () => {
        for (const id of held) this.active.delete(id);
      },
    };
  }
}
