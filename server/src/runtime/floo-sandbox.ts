import path from "node:path";
import type { SandboxMode, FileEntry } from "../../../shared/src/protocol.ts";
import type {
  Sandbox,
  ExecResult,
  ExecOptions,
  ReadFileChunksOptions,
  PtyHandle,
  PtySpawnOpts,
} from "./sandbox-types.ts";
import { proxyEnv } from "./proxy-env.ts";

// Floo cloud sandboxes (https://getfloo.com), modeled on e2b-sandbox.ts.
//
// Floo publishes a Python SDK (`floo-sandbox` on PyPI) but no JavaScript one,
// so this backend speaks the same wire protocol that SDK speaks: one POST per
// call to `/v1/sandbox/<call>` on https://api.getfloo.com, signed in with a
// Floo API key. The request body is one line of JSON (the call's arguments)
// followed by any bytes the call carries; the answer comes back in the same
// shape. The `Floo-Sandbox-Wire` header says which protocol version we speak.
//
// A Floo sandbox's files live in a workspace that needs no machine; a micro-VM
// attaches when a command runs and lets go once the sandbox goes idle, so
// there is no idle-pause bookkeeping here like the E2B backend has. The
// sandbox keeps its files, env and id between machines, which is what makes
// the persisted `sandbox_id` reconnect path below work.

const API_URL = (process.env.AGENT_WEB_FLOO_API_URL || "https://api.getfloo.com").replace(/\/+$/, "");
const APP_NAME = process.env.AGENT_WEB_FLOO_APP || "oiia";
// The image a new sandbox is built from, as a Dockerfile. The default mirrors
// the Python SDK's `Image.debian_slim()` (Debian with Python, a compiler, pip,
// wheel and uv), plus git and curl, which agent sessions reach for first.
const DOCKERFILE =
  process.env.AGENT_WEB_FLOO_DOCKERFILE ||
  [
    "FROM python:3.12-slim-trixie",
    "RUN apt-get update && apt-get install -y --no-install-recommends gcc gfortran build-essential git curl ca-certificates && rm -rf /var/lib/apt/lists/*",
    "RUN pip install --upgrade pip wheel uv",
    "RUN mkdir -p /workspace",
    "",
  ].join("\n");
// How long a sandbox lives, in seconds. Sessions are durable, so this is long;
// when a sandbox does expire, the next operation creates a fresh one (without
// the old files, unlike E2B's snapshot restore).
const LIFETIME_SECONDS = Number(process.env.AGENT_WEB_FLOO_TIMEOUT_SECONDS || 7 * 24 * 3600);
const EXEC_TIMEOUT_MS = 60_000;
const ROOT = "/workspace";
// How long one `output`/`image` call waits on the service for news.
const WAIT_SECONDS = 20;

export function flooConfigured(): boolean {
  return Boolean(
    process.env.AGENT_WEB_FLOO_KEY || process.env.FLOO_API_KEY || process.env.FLOO_KEY,
  );
}

function apiKey(): string {
  const k =
    process.env.AGENT_WEB_FLOO_KEY || process.env.FLOO_API_KEY || process.env.FLOO_KEY;
  if (!k) throw new Error("Floo is not configured (missing AGENT_WEB_FLOO_KEY).");
  return k;
}

interface FlooAnswer {
  fields: Record<string, unknown>;
  payload: Uint8Array;
}

interface FlooEntry {
  kind?: string;
  size?: number;
  is_dir?: boolean;
}

export class FlooSandbox implements Sandbox {
  readonly root = ROOT;
  readonly mode: SandboxMode;
  private readonly userId: string;
  private sandboxId?: string;
  private readonly onSandboxId?: (id: string) => void;
  private readonly onConnecting?: (connecting: boolean) => void;
  private readonly proxyUrl?: string | null;
  private readonly existingOnly: boolean;
  private ensurePromise: Promise<string> | null = null;

  constructor(opts: {
    userId: string;
    mode: SandboxMode;
    sandboxId?: string;
    onSandboxId?: (id: string) => void;
    proxyUrl?: string | null;
    onConnecting?: (connecting: boolean) => void;
    existingOnly?: boolean;
  }) {
    this.userId = opts.userId;
    this.mode = opts.mode;
    this.sandboxId = opts.sandboxId || undefined;
    this.onSandboxId = opts.onSandboxId;
    this.proxyUrl = opts.proxyUrl;
    this.onConnecting = opts.onConnecting;
    this.existingOnly = opts.existingOnly ?? false;
  }

  canWrite(): boolean {
    return this.mode !== "read-only";
  }

  resolve(relPath: string): string {
    const clean = relPath.replace(/^[/\\]+/, "");
    const abs = path.posix.normalize(path.posix.join(ROOT, clean));
    if (abs !== ROOT && !abs.startsWith(ROOT + "/")) throw new Error(`path escapes workspace: ${relPath}`);
    return abs;
  }

  toRel(absPath: string): string {
    const rel = path.posix.relative(ROOT, absPath);
    return rel === "" ? "." : rel;
  }

  close(): void {
    // Nothing to release: the sandbox's machine lets go on its own when idle,
    // and its files and id persist for the next reconnect.
  }

  private async call(
    name: string,
    args: Record<string, unknown>,
    payload?: Uint8Array,
  ): Promise<FlooAnswer> {
    const orgId = process.env.AGENT_WEB_FLOO_ORG_ID || process.env.FLOO_ORG_ID;
    const head = new TextEncoder().encode(JSON.stringify(args) + "\n");
    const body = new Uint8Array(head.byteLength + (payload?.byteLength ?? 0));
    body.set(head, 0);
    if (payload) body.set(payload, head.byteLength);
    const res = await fetch(`${API_URL}/v1/sandbox/${name}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey()}`,
        "Content-Type": "application/octet-stream",
        "User-Agent": "oiia",
        "Floo-Sandbox-Wire": "1",
        ...(orgId ? { "X-Floo-Org-Id": orgId } : {}),
      },
      body,
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) {
      const said = new TextDecoder().decode(bytes.slice(0, 300));
      throw new Error(`Floo answered ${res.status}${said ? `: ${said}` : ""}`);
    }
    const newline = bytes.indexOf(0x0a);
    if (newline < 0) throw new Error("Floo's answer made no sense");
    const fields = JSON.parse(new TextDecoder().decode(bytes.slice(0, newline))) as Record<
      string,
      unknown
    >;
    const error = fields.error as { raised?: string; message?: string; errno?: number } | undefined;
    if (error) {
      const message = error.message ?? (error.errno != null ? `errno ${error.errno}` : "Floo call failed");
      const err = new Error(message) as Error & { raised?: string; errno?: number };
      err.raised = error.raised;
      err.errno = error.errno;
      throw err;
    }
    return { fields, payload: bytes.slice(newline + 1) };
  }

  private isNotFound(e: unknown): boolean {
    const err = e as { raised?: string; errno?: number; message?: string };
    return err?.raised === "NotFoundError" || err?.errno === 2; // ENOENT
  }

  private async ensureSandbox(): Promise<string> {
    if (!this.ensurePromise) {
      this.ensurePromise = this.acquire().catch((e) => {
        this.ensurePromise = null;
        throw e;
      });
    }
    return this.ensurePromise;
  }

  private async acquire(): Promise<string> {
    this.onConnecting?.(true);
    try {
      if (this.sandboxId) {
        const id = this.sandboxId;
        try {
          // `session` answers for a sandbox that is running or finished; a
          // finished one has no files left to reconnect to, so check `wait`
          // with no waiting for an exit code too.
          await this.call("session", { sandbox_id: id });
          const waited = await this.call("wait", { sandbox_id: id, seconds: 0 });
          if (waited.fields.exit_code == null) return id;
          if (this.existingOnly) throw new Error("the existing Floo sandbox is no longer available");
          this.sandboxId = undefined;
        } catch (e) {
          if (this.existingOnly) throw e;
          if (!this.isNotFound(e)) throw e;
          this.sandboxId = undefined;
        }
      }
      if (this.existingOnly) throw new Error("an existing Floo sandbox is required for file access");
      const app = await this.call("app", { name: APP_NAME, create_if_missing: true });
      const appId = app.fields.app_id as string;
      // An image a Dockerfile builds is asked for until it is built; the first
      // time that takes minutes, so no one call waits that long.
      while (
        !(await this.call("image", { dockerfile: DOCKERFILE, seconds: WAIT_SECONDS })).fields.built
      ) {
        // keep asking
      }
      const created = await this.call("create", {
        app_id: appId,
        timeout: LIFETIME_SECONDS,
        dockerfile: DOCKERFILE,
      });
      const id = created.fields.sandbox_id as string;
      this.sandboxId = id;
      this.onSandboxId?.(id);
      await this.call("mkdir", { sandbox_id: id, path: ROOT, parents: true }).catch(() => {});
      await this.call("set_tags", {
        sandbox_id: id,
        tags: { userId: this.userId.slice(0, 256), app: "oiia" },
      }).catch(() => {});
      return id;
    } finally {
      this.onConnecting?.(false);
    }
  }

  private async sandboxCall(
    name: string,
    args: Record<string, unknown>,
    payload?: Uint8Array,
  ): Promise<FlooAnswer> {
    const sandboxId = await this.ensureSandbox();
    return this.call(name, { sandbox_id: sandboxId, ...args }, payload);
  }

  // Hand on the chunks an `run`/`output` answer holds: each is named by
  // [file descriptor, size] and its bytes follow the JSON line in order.
  private chunks(answer: FlooAnswer): { fd: number; data: Uint8Array }[] {
    const named = (answer.fields.chunks ?? []) as [number, number][];
    const out: { fd: number; data: Uint8Array }[] = [];
    let start = 0;
    for (const [fd, size] of named) {
      out.push({ fd, data: answer.payload.slice(start, start + size) });
      start += size;
    }
    return out;
  }

  private async runCommand(
    args: string[],
    opts: {
      timeoutMs: number;
      signal?: AbortSignal;
      pty?: { cols: number; rows: number };
      env?: Record<string, string>;
      onChunk?: (fd: number, data: Uint8Array) => void;
    },
  ): Promise<{ exitCode: number | null; timedOut: boolean; processId: string; kill: () => Promise<void> }> {
    const sandboxId = await this.ensureSandbox();
    const started = await this.call("run", {
      sandbox_id: sandboxId,
      args,
      workdir: ROOT,
      env: { ...proxyEnv(this.proxyUrl), ...opts.env },
      timeout: Math.max(1, Math.ceil(opts.timeoutMs / 1000)),
      ...(opts.pty ? { pty: [opts.pty.rows, opts.pty.cols] } : {}),
    });
    const processId = started.fields.process_id as string;
    const kill = async () => {
      await this.call("kill", { sandbox_id: sandboxId, process_id: processId }).catch(() => {});
    };
    let taken = 0;
    const handOn = (answer: FlooAnswer) => {
      const chunks = this.chunks(answer);
      for (const chunk of chunks) opts.onChunk?.(chunk.fd, chunk.data);
      const after = answer.fields.after;
      taken = (typeof after === "number" && after >= taken ? after : taken) + chunks.length;
      return answer.fields.ended === true;
    };
    let answer = started;
    const onAbort = () => void kill();
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (!handOn(answer)) {
        answer = await this.call("output", {
          sandbox_id: sandboxId,
          process_id: processId,
          after: taken,
          seconds: WAIT_SECONDS,
        });
      }
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
      await this.call("forget", { sandbox_id: sandboxId, process_id: processId }).catch(() => {});
    }
    const returncode = answer.fields.returncode;
    return {
      exitCode: typeof returncode === "number" ? returncode : null,
      timedOut: answer.fields.timed_out === true,
      processId,
      kill,
    };
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const timeoutMs = opts.timeoutMs ?? EXEC_TIMEOUT_MS;
    const decoder = new TextDecoder();
    let stdout = "";
    let stderr = "";
    const result = await this.runCommand(["bash", "-lc", command], {
      timeoutMs,
      signal: opts.signal,
      onChunk: (fd, data) => {
        if (fd === 2) stderr += decoder.decode(data, { stream: true });
        else stdout += decoder.decode(data, { stream: true });
      },
    });
    stdout += decoder.decode();
    if (result.timedOut) {
      return { stdout, stderr: stderr || "command timed out", exitCode: 124, timedOut: true };
    }
    if (opts.signal?.aborted) {
      return { stdout, stderr: stderr || "interrupted", exitCode: 130, timedOut: false };
    }
    return { stdout, stderr, exitCode: result.exitCode ?? 0, timedOut: false };
  }

  async openPty(opts: PtySpawnOpts): Promise<PtyHandle> {
    const sandboxId = await this.ensureSandbox();
    const started = await this.call("run", {
      sandbox_id: sandboxId,
      args: ["bash", "-l"],
      workdir: ROOT,
      env: { ...proxyEnv(this.proxyUrl), TERM: "xterm-256color" },
      timeout: Math.max(1, Math.floor(Number(process.env.AGENT_WEB_PTY_MAX_MS || 3_600_000) / 1000)),
      pty: [opts.rows, opts.cols],
    });
    const processId = started.fields.process_id as string;
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      opts.onExit(code);
    };
    void (async () => {
      let taken = 0;
      let answer = started;
      try {
        for (;;) {
          const chunks = this.chunks(answer);
          for (const chunk of chunks) opts.onData(chunk.data);
          const after = answer.fields.after;
          taken = (typeof after === "number" && after >= taken ? after : taken) + chunks.length;
          if (answer.fields.ended === true) break;
          answer = await this.call("output", {
            sandbox_id: sandboxId,
            process_id: processId,
            after: taken,
            seconds: WAIT_SECONDS,
          });
        }
        const returncode = answer.fields.returncode;
        finish(typeof returncode === "number" ? returncode : null);
      } catch {
        finish(null);
      } finally {
        await this.call("forget", { sandbox_id: sandboxId, process_id: processId }).catch(() => {});
      }
    })();
    return {
      write: async (data) => {
        if (data.byteLength === 0) return;
        await this.call(
          "stdin",
          { sandbox_id: sandboxId, process_id: processId, end: false },
          data,
        ).catch(() => {});
      },
      resize: async (cols, rows) => {
        await this.call("resize_pty", {
          sandbox_id: sandboxId,
          process_id: processId,
          rows,
          columns: cols,
        }).catch(() => {});
      },
      kill: async () => {
        await this.call("kill", { sandbox_id: sandboxId, process_id: processId }).catch(() => {});
        finish(130);
      },
    };
  }

  async readFile(relPath: string): Promise<string> {
    return new TextDecoder().decode(await this.readFileBytes(relPath));
  }

  async statFile(relPath: string): Promise<FileEntry | null> {
    const abs = this.resolve(relPath);
    const answer = await this.sandboxCall("lookup", { path: abs });
    const entry = answer.fields.entry as FlooEntry | null;
    if (!entry) return null;
    return {
      name: path.posix.basename(abs),
      path: this.toRel(abs),
      kind: entry.is_dir ? "directory" : "file",
      size: entry.size ?? 0,
      // The wire entry carries no modification time.
      modifiedAt: 0,
    };
  }

  async readFileBytes(relPath: string): Promise<Uint8Array> {
    const abs = this.resolve(relPath);
    const answer = await this.sandboxCall("read", { path: abs });
    return answer.payload;
  }

  async *readFileChunks(
    relPath: string,
    opts: ReadFileChunksOptions = {},
  ): AsyncGenerator<Uint8Array> {
    // The wire `read` call returns a file whole; slice the requested range
    // out of it rather than asking the sandbox for pieces.
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("file read aborted");
    const bytes = await this.readFileBytes(relPath);
    const start = Math.max(0, Math.floor(opts.start ?? 0));
    const end =
      opts.endExclusive == null
        ? bytes.byteLength
        : Math.min(bytes.byteLength, Math.max(start, Math.floor(opts.endExclusive)));
    const CHUNK = 1024 * 1024;
    for (let at = start; at < end; at += CHUNK) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("file read aborted");
      yield bytes.slice(at, Math.min(end, at + CHUNK));
    }
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    await this.writeFileBytes(relPath, new TextEncoder().encode(content));
  }

  async writeFileBytes(
    relPath: string,
    data: Uint8Array,
    opts?: { allowReadOnly?: boolean },
  ): Promise<void> {
    if (!opts?.allowReadOnly && !this.canWrite()) throw new Error("workspace is read-only");
    const abs = this.resolve(relPath);
    // `write` creates or replaces a file, creating its parent directories.
    await this.sandboxCall("write", { path: abs, mode: null }, data);
  }

  async listDir(relPath: string): Promise<FileEntry[]> {
    const abs = this.resolve(relPath || ".");
    const answer = await this.sandboxCall("children", { path: abs });
    const children = (answer.fields.children ?? {}) as Record<string, FlooEntry>;
    const mapped: FileEntry[] = Object.entries(children)
      .filter(([name]) => name !== ".git")
      .map(([name, entry]) => ({
        name,
        path: this.toRel(path.posix.join(abs, name)),
        kind: entry.is_dir ? ("directory" as const) : ("file" as const),
        size: entry.size ?? 0,
        modifiedAt: 0,
      }));
    mapped.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return mapped;
  }
}
