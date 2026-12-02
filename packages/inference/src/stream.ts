/** Server-sent events, and the AnswerStream wrapper shared by streaming adapters and fakes. */
import type { Answer, AnswerStream } from "./capabilities.ts";

/** Yields the `data` payload of each event in a server-sent event stream. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let newline = buffer.search(/\r?\n/);
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(buffer[newline] === "\r" ? newline + 2 : newline + 1);
        if (line === "") {
          if (data.length > 0) yield data.join("\n");
          data = [];
        } else if (line.startsWith("data:")) {
          data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
        }
        newline = buffer.search(/\r?\n/);
      }
    }
    if (buffer.startsWith("data:")) data.push(buffer.slice(buffer.startsWith("data: ") ? 6 : 5));
    if (data.length > 0) yield data.join("\n");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * Wraps a generator that yields text and returns the finished Answer. The generator starts when
 * iteration starts. `done` resolves with the answer, or rejects with the failure, or rejects if the
 * reader stops early.
 */
export function answerStream(run: () => AsyncGenerator<string, Answer>): AnswerStream {
  let resolve!: (answer: Answer) => void;
  let reject!: (error: unknown) => void;
  const done = new Promise<Answer>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Callers that only iterate must not see an unhandled rejection; awaiting `done` still rejects.
  done.catch(() => {});
  let started = false;
  return {
    done,
    async *[Symbol.asyncIterator]() {
      if (started) throw new Error("an answer stream can be iterated only once");
      started = true;
      const generator = run();
      let settled = false;
      try {
        for (;;) {
          const step = await generator.next();
          if (step.done === true) {
            settled = true;
            resolve(step.value);
            return;
          }
          yield step.value;
        }
      } catch (error) {
        settled = true;
        reject(error);
        throw error;
      } finally {
        if (!settled) {
          reject(new Error("the answer stream was abandoned before it finished"));
          await generator.return(undefined as never).catch(() => {});
        }
      }
    },
  };
}
