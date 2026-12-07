import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { BrowserSignedOut, SlackRateLimited, SlackTransportFailure } from "../domain/errors.ts";
import type { TokenScope } from "../domain/token-scope.ts";
import { WRONG_TOKEN_ERRORS } from "../domain/token-scope.ts";
import { SLACK_PAGE_MARKER, SLACK_PAGE_SCRIPT } from "./slack-page-script.ts";

/** The ego task space that holds the signed-in Slack tab. */
export const BROWSER_SPACE = "slackcli";

const RUN_TIMEOUT_MS = 120_000;

export type EnvRecord = Readonly<Record<string, string | undefined>>;

/** `EGO_BROWSER` may name a wrapper with arguments, such as `ssh mac ego-browser`. */
const egoCommand = (env: EnvRecord): ReadonlyArray<string> => {
  const words = (env["EGO_BROWSER"] ?? "").split(/\s+/).filter((word) => word.length > 0);
  return words.length > 0 ? words : ["ego-browser"];
};

const runScript = (method: string, input: object, env: EnvRecord) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        const [command = "ego-browser", ...args] = egoCommand(env);
        const child = spawn(command, [...args, "nodejs"], {
          signal,
          timeout: RUN_TIMEOUT_MS,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
        child.on("error", reject);
        child.on("close", (code) => {
          // ego prints console output to stderr when stdout is not a terminal.
          const line = `${out}\n${err}`
            .split("\n")
            .map((entry) => entry.trim())
            .reverse()
            .find((entry) => entry.startsWith(SLACK_PAGE_MARKER));
          if (line !== undefined) resolve(line.slice(SLACK_PAGE_MARKER.length));
          else reject(new Error(err.trim().split("\n").pop() || `ego-browser exited with ${code}`));
        });
        child.stdin.end(`const INPUT = ${JSON.stringify(input)};\n${SLACK_PAGE_SCRIPT}`);
      }),
    catch: (cause) =>
      new SlackTransportFailure({
        method,
        detail: `the ego browser call failed (${cause instanceof Error ? cause.message : String(cause)}). Check that ego lite is running`,
      }),
  });

const signedOut = (space: unknown) => new BrowserSignedOut({ space: String(space) });

interface PageAnswer {
  readonly kind: string;
  readonly space?: unknown;
  readonly status?: number;
  readonly retryAfter?: number;
  readonly body?: unknown;
  readonly contentType?: string;
}

const parseAnswer = (method: string, text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as PageAnswer,
    catch: () => new SlackTransportFailure({ method, detail: "the browser answer was not JSON" }),
  });

export interface BrowserAnswer {
  readonly status: number;
  readonly body: unknown;
}

/** One Web API method, sent from the signed-in Slack tab. */
export const browserCall = (
  method: string,
  params: Readonly<Record<string, string>>,
  scope: TokenScope,
  env: EnvRecord = process.env
) =>
  Effect.gen(function* () {
    const text = yield* runScript(
      method,
      {
        kind: "call",
        space: BROWSER_SPACE,
        method,
        params,
        scope,
        wrongToken: [...WRONG_TOKEN_ERRORS],
      },
      env
    );
    const answer = yield* parseAnswer(method, text);
    if (answer.kind === "signedOut") return yield* signedOut(answer.space);
    if (answer.status === 429) {
      return yield* new SlackRateLimited({
        method,
        retryAfterSeconds: Math.max(1, answer.retryAfter ?? 0),
      });
    }
    return { status: answer.status ?? 0, body: answer.body } satisfies BrowserAnswer;
  });

export interface BrowserFile {
  readonly status: number;
  readonly bytes: Uint8Array;
  readonly contentType: string | undefined;
}

/** One private file, fetched with the Slack tab's cookies. */
export const browserDownload = (method: string, url: string, env: EnvRecord = process.env) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "slackcli-")),
      catch: () => new SlackTransportFailure({ method, detail: "could not make a temporary folder" }),
    }),
    (folder) =>
      Effect.gen(function* () {
        const saveAs = join(folder, "file");
        const text = yield* runScript(
          method,
          { kind: "download", space: BROWSER_SPACE, url, saveAs },
          env
        );
        const answer = yield* parseAnswer(method, text);
        if (answer.kind === "signedOut") return yield* signedOut(answer.space);
        const status = answer.status ?? 0;
        const bytes =
          status >= 200 && status < 300
            ? yield* Effect.tryPromise({
                try: () => readFile(saveAs),
                catch: () =>
                  new SlackTransportFailure({ method, detail: "the browser saved no file" }),
              })
            : new Uint8Array();
        return {
          status,
          bytes: new Uint8Array(bytes),
          contentType: answer.contentType,
        } satisfies BrowserFile;
      }),
    (folder) => Effect.promise(() => rm(folder, { recursive: true, force: true }))
  );
