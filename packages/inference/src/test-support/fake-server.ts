/** A local HTTP server for adapter tests: real sockets, scripted routes, every request recorded. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
  json(): unknown;
  text(): string;
}

export type Handler = (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;

export interface FakeServer {
  readonly url: string;
  readonly requests: RecordedRequest[];
  /** Handlers by `METHOD /path`; each request takes the next handler for its route. */
  route(key: string, ...handlers: Handler[]): void;
  close(): Promise<void>;
}

export async function startFakeServer(): Promise<FakeServer> {
  const routes = new Map<string, Handler[]>();
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const recorded: RecordedRequest = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body,
        json: () => JSON.parse(body.toString("utf8")),
        text: () => body.toString("utf8"),
      };
      requests.push(recorded);
      const handler = routes.get(`${recorded.method} ${recorded.path}`)?.shift();
      if (handler === undefined) {
        res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "no_route" } }));
        return;
      }
      Promise.resolve(handler(recorded, res)).catch(() => res.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    route(key, ...handlers) {
      routes.set(key, [...(routes.get(key) ?? []), ...handlers]);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Handler {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  };
}

export function sse(events: readonly string[]): Handler {
  return (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) res.write(`data: ${event}\n\n`);
    res.end();
  };
}

/** A chat-completions reply with the given content and usage. */
export function chatReply(content: string, usage = { prompt_tokens: 10, completion_tokens: 5 }, finish = "stop"): Handler {
  return json(200, {
    id: "x",
    object: "chat.completion",
    model: "test-model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
    usage,
  });
}

/** Parses a multipart body into its parts, enough for the speech contract's two parts. */
export function multipart(request: RecordedRequest): Map<string, { filename?: string; type?: string; data: Buffer }> {
  const type = request.headers["content-type"] ?? "";
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(type);
  const marker = `--${boundary?.[1] ?? boundary?.[2] ?? ""}`;
  const parts = new Map<string, { filename?: string; type?: string; data: Buffer }>();
  const raw = request.body.toString("latin1");
  for (const section of raw.split(marker).slice(1)) {
    if (section.startsWith("--")) break;
    const split = section.indexOf("\r\n\r\n");
    const head = section.slice(2, split);
    const data = Buffer.from(section.slice(split + 4, section.length - 2), "latin1");
    const name = /name="([^"]+)"/.exec(head)?.[1] ?? "";
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    const partType = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1];
    parts.set(name, { ...(filename === undefined ? {} : { filename }), ...(partType === undefined ? {} : { type: partType }), data });
  }
  return parts;
}
