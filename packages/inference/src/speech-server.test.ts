import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InferenceError } from "./errors.ts";
import { parseBaseUrl } from "./http.ts";
import { SpeechServerDiarizer, SpeechServerTranscriber, type SpeechTranscriberOptions } from "./speech-server.ts";
import { json, multipart, startFakeServer, type FakeServer } from "./test-support/fake-server.ts";

let server: FakeServer;
beforeEach(async () => {
  server = await startFakeServer();
});
afterEach(async () => {
  await server.close();
});

const audio = new Blob([new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])], { type: "audio/wav" });

function transcriber(overrides: Partial<SpeechTranscriberOptions> = {}) {
  return new SpeechServerTranscriber({
    backend: "speech",
    endpoint: { baseUrl: parseBaseUrl(`${server.url}/v1`), timeoutMs: 5_000 },
    model: "whisper-large",
    cost: { unit: "seconds", realtimeFactor: 0.5 },
    vocabularyHints: true,
    languages: "any",
    ...overrides,
  });
}

function diarizer(voiceProfiles = true) {
  return new SpeechServerDiarizer({
    backend: "speech",
    endpoint: { baseUrl: parseBaseUrl(`${server.url}/v1`), timeoutMs: 5_000 },
    model: "pyannote",
    cost: { unit: "usd", perAudioMinute: 0.006 },
    speakerCountHints: true,
    voiceProfiles,
  });
}

const transcript = {
  model: "whisper-large-v3",
  languages: ["en"],
  audio_ms: 60_000,
  processing_ms: 9_000,
  words: [
    { text: "Brannoc", start_ms: 0, end_ms: 400, confidence: 0.62, aligned: true },
    { text: "lies", start_ms: 400, end_ms: 700, confidence: 0.97, aligned: false },
  ],
};

describe("transcription", () => {
  it("sends the audio and hints, and reads timed words", async () => {
    server.route("POST /v1/transcribe", json(200, transcript));
    const result = await transcriber().transcribe({ audio, durationMs: 60_000, languages: ["en"], vocabulary: ["Brannoc", "Carrow"] });

    const parts = multipart(server.requests[0]!);
    expect(parts.get("audio")?.type).toBe("audio/wav");
    expect(Array.from(parts.get("audio")?.data ?? [])).toEqual([82, 73, 70, 70, 1, 2, 3, 4]);
    expect(JSON.parse(parts.get("options")?.data.toString() ?? "")).toEqual({ languages: ["en"], vocabulary: ["Brannoc", "Carrow"] });
    expect(result.words).toEqual([
      { text: "Brannoc", startMs: 0, endMs: 400, confidence: 0.62, aligned: true },
      { text: "lies", startMs: 400, endMs: 700, confidence: 0.97, aligned: false },
    ]);
    expect(result.languages).toEqual(["en"]);
    expect(result.call).toMatchObject({
      backend: "speech",
      stage: "transcription",
      model: "whisper-large-v3",
      estimate: { unit: "seconds", amount: 30 },
      cost: { unit: "seconds", amount: 9 },
      attempts: 1,
    });
  });

  it("sends no vocabulary to a server that takes no hints", async () => {
    server.route("POST /v1/transcribe", json(200, transcript));
    const plain = transcriber({ vocabularyHints: false });
    expect(plain.capabilities.vocabularyHints).toBe(false);
    await plain.transcribe({ audio, durationMs: 1000, vocabulary: ["Brannoc"] });
    expect(JSON.parse(multipart(server.requests[0]!).get("options")?.data.toString() ?? "")).toEqual({});
  });

  it("rejects words with impossible timings or confidence", async () => {
    server.route(
      "POST /v1/transcribe",
      json(200, { ...transcript, words: [{ text: "x", start_ms: 500, end_ms: 100, confidence: 0.5, aligned: true }] }),
      json(200, { ...transcript, words: [{ text: "x", start_ms: 0, end_ms: 100, confidence: 3, aligned: true }] }),
    );
    await expect(transcriber().transcribe({ audio, durationMs: 1000 })).rejects.toMatchObject({ kind: "bad_response" });
    await expect(transcriber().transcribe({ audio, durationMs: 1000 })).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("classifies an oversized upload", async () => {
    server.route("POST /v1/transcribe", json(413, { error: { code: "audio_too_long" } }));
    await expect(transcriber().transcribe({ audio, durationMs: 1000 })).rejects.toMatchObject({ kind: "input_too_large", stage: "transcription" });
  });
});

describe("diarization", () => {
  const profile = { id: "0e6b1a3c-0000-4000-8000-000000000001", embedding: new Float32Array([0.5, 0.25]) };
  const diarization = {
    model: "pyannote-3.1",
    audio_ms: 120_000,
    turns: [
      { speaker: "SPEAKER_00", start_ms: 0, end_ms: 5_000 },
      { speaker: "SPEAKER_01", start_ms: 5_000, end_ms: 9_000 },
    ],
    speakers: [
      { label: "SPEAKER_00", embedding: [0.5, 0.25], profile_id: profile.id, similarity: 0.91 },
      { label: "SPEAKER_01" },
    ],
  };

  it("sends hints and profiles, and reads turns and matched speakers", async () => {
    server.route("POST /v1/diarize", json(200, diarization));
    const result = await diarizer().diarize({ audio, durationMs: 120_000, speakers: { min: 2, max: 5 }, profiles: [profile] });

    expect(JSON.parse(multipart(server.requests[0]!).get("options")?.data.toString() ?? "")).toEqual({
      min_speakers: 2,
      max_speakers: 5,
      profiles: [{ id: profile.id, embedding: [0.5, 0.25] }],
    });
    expect(result.turns).toEqual([
      { speaker: "SPEAKER_00", startMs: 0, endMs: 5_000 },
      { speaker: "SPEAKER_01", startMs: 5_000, endMs: 9_000 },
    ]);
    expect(result.speakers[0]).toMatchObject({ label: "SPEAKER_00", profileId: profile.id, similarity: 0.91 });
    expect(Array.from(result.speakers[0]?.embedding ?? [])).toEqual([0.5, 0.25]);
    expect(result.speakers[1]).toEqual({ label: "SPEAKER_01" });
    expect(result.call).toMatchObject({ cost: { unit: "usd", amount: 2 * 0.006 }, model: "pyannote-3.1" });
  });

  it("refuses a match to a profile that was not sent", async () => {
    server.route("POST /v1/diarize", json(200, diarization));
    await expect(diarizer().diarize({ audio, durationMs: 1000 })).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("refuses a turn by a speaker it did not list", async () => {
    server.route("POST /v1/diarize", json(200, { ...diarization, turns: [{ speaker: "SPEAKER_09", start_ms: 0, end_ms: 1 }] }));
    await expect(diarizer().diarize({ audio, durationMs: 1000, profiles: [profile] })).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("does not send voice profiles to a server that cannot match them", async () => {
    const error = await diarizer(false).diarize({ audio, durationMs: 1000, profiles: [profile] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InferenceError);
    expect(error).toMatchObject({ kind: "misconfigured" });
    expect(server.requests).toHaveLength(0);
  });
});
