import { expect, test } from "vitest";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("conversation CLI reads and replies over one authenticated endpoint with clean JSON", async () => {
  const requests: Array<{
    operation: string;
    prompt: string;
    browserConfig: { resumeConversationUrl: string };
  }> = [];
  const url = "https://chatgpt.com/c/cli-routing";
  const server = http.createServer(async (req, res) => {
    expect(req.url).toBe("/runs");
    expect(req.headers.authorization).toBe("Bearer fixture-token");
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.end(
      JSON.stringify({
        type: "result",
        result: {
          conversationClosed: payload.operation === "close" ? true : undefined,
          answerText: "answer",
          answerMarkdown: "answer",
          conversation:
            payload.operation === "read"
              ? { url, completionVerified: true, messages: [] }
              : undefined,
        },
      }) + "\n",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  try {
    for (const extra of [[], ["-p", "continue"], ["--close"]]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "bin/oracle-cli.ts",
          "conversation",
          url,
          "--json",
          "--remote-host",
          `127.0.0.1:${address.port}`,
          "--remote-token",
          "fixture-token",
          ...extra,
        ],
        { env: { ...process.env, ORACLE_REMOTE_HOST: "", ORACLE_REMOTE_TOKEN: "" } },
      );
      expect(JSON.parse(stdout).answerText).toBe("answer");
    }
    expect(
      requests.map(({ operation, prompt, browserConfig }) => [
        operation,
        prompt,
        browserConfig.resumeConversationUrl,
      ]),
    ).toEqual([
      ["read", "", url],
      ["send", "continue", url],
      ["close", "", url],
    ]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}, 30_000);
