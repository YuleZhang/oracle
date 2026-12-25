import { loadUserConfig } from "../config.js";
import { resolveRemoteServiceConfig } from "../remote/remoteServiceConfig.js";
import { createRemoteBrowserExecutor } from "../remote/client.js";
import { conversationKey } from "../remote/conversationTabs.js";

/** One URL-based entry point; an omitted prompt means a read, never an implicit send. */
export async function executeConversation(
  url: string,
  options: { prompt?: string; remoteHost?: string; remoteToken?: string } = {},
) {
  conversationKey(url);
  const { config } = await loadUserConfig();
  const remote = resolveRemoteServiceConfig({
    cliHost: options.remoteHost,
    cliToken: options.remoteToken,
    userConfig: config,
  });
  if (!remote.host)
    throw new Error("Configure the Oracle bridge host before accessing a remote conversation.");
  const result = await createRemoteBrowserExecutor({ host: remote.host, token: remote.token })({
    operation: options.prompt === undefined ? "read" : "send",
    prompt: options.prompt ?? "",
    config: { resumeConversationUrl: url, modelStrategy: "current", archiveConversations: "never" },
  });
  if (options.prompt === undefined && !result.conversation)
    throw new Error(
      "The bridge did not return a conversation snapshot; install the same build on the Windows host.",
    );
  return result;
}
