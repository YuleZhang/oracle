import type { SavedBrowserImage } from "../browser/types.js";
import type { BrowserRuntimeMetadata } from "../sessionManager.js";
import { extractStableConversationIdFromUrl } from "../browser/conversationUrl.js";

export function conversationKey(url: string): string {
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
    throw new Error("Conversation tab reuse requires an HTTPS ChatGPT conversation URL.");
  }
  return id;
}

/** Conversation locks and capture cache. Live Chrome remains the source of truth. */
export class ConversationTabs {
  private readonly tabs = new Map<
    string,
    {
      runtime: BrowserRuntimeMetadata;
      ready: boolean;
      answerText: string;
      imageSignature?: string;
      savedImages?: SavedBrowserImage[];
    }
  >();
  private readonly active = new Set<string>();

  acquire(url?: string | null, operation: "read" | "send" | "close" = "send") {
    const held = new Set<string>();
    const claim = (id: string) => {
      if (held.has(id)) return;
      if (this.active.has(id))
        throw new Error("This conversation already has an active run; wait before following up.");
      this.active.add(id);
      held.add(id);
    };
    let target:
      | (BrowserRuntimeMetadata & {
          answerText: string;
          imageSignature?: string;
          savedImages?: SavedBrowserImage[];
        })
      | undefined;
    if (url) {
      const id = conversationKey(url);
      if (this.active.has(id))
        throw new Error("This conversation already has an active run; wait before following up.");
      const entry = this.tabs.get(id);
      if (entry && !entry.ready && operation !== "read")
        throw new Error(
          "The previous conversation run is incomplete or ambiguous; read the conversation before submitting another prompt.",
        );
      claim(id);
      if (entry) {
        target = {
          ...entry.runtime,
          answerText: entry.answerText,
          imageSignature: entry.imageSignature,
          savedImages: entry.savedImages,
        };
        if (operation === "send") entry.ready = false;
      }
    }
    return {
      target,
      remember: (
        runtime: BrowserRuntimeMetadata,
        ready = false,
        answerText = "",
        savedImages?: SavedBrowserImage[],
        imageSignature?: string,
      ) => {
        if (!runtime.tabUrl || !runtime.chromeTargetId || !runtime.chromePort) return;
        let id: string;
        try {
          id = conversationKey(runtime.tabUrl);
        } catch {
          return;
        }
        claim(id);
        const previous = this.tabs.get(id);
        const ownedRecoveryTarget =
          runtime.ownedRecoveryTarget ??
          (previous?.runtime.chromeTargetId === runtime.chromeTargetId
            ? previous.runtime.ownedRecoveryTarget
            : undefined);
        this.tabs.set(id, {
          runtime: { ...runtime, ownedRecoveryTarget },
          ready,
          answerText,
          imageSignature,
          savedImages: savedImages ?? previous?.savedImages,
        });
      },
      forget: () => {
        for (const id of held) this.tabs.delete(id);
      },
      release: () => {
        for (const id of held) this.active.delete(id);
      },
    };
  }
}
