/**
 * @file log plugin — API factory.
 *
 * Builds the `LogApi` over the plugin's `{ config, state }` core context:
 * the leveled loggers (via a shared `append`), the frozen `trace()` snapshot,
 * the live `expect()` chain, `addSink`, and `reset`.
 */
import { createExpectChain } from "./expect";
import type {
  ExpectChain,
  LogApi,
  LogConfig,
  LogEntry,
  LogLevel,
  LogSink,
  LogState
} from "./types";

/** Entries the trace keeps after a drop: the newest ones. */
const TRACE_KEPT = 1000;

/** Entries the trace holds at most: at this length the oldest are dropped down to {@link TRACE_KEPT}. */
const TRACE_HELD = 2 * TRACE_KEPT;

/** How many causes deep an error is recorded: an error whose cause points back at it stops here. */
const CAUSE_DEPTH = 4;

/** An `Error` as the plain fields an `error` entry records; `cause` only when the error has one. */
type ErrorRecord = {
  name: string;
  message: string;
  stack: string | undefined;
  /** An `ErrorRecord` for an `Error` cause, else what `causeValue` made of it. */
  cause?: unknown;
};

/** Core-plugin context surface available to the log API factory. */
type LogContext = {
  readonly config: Readonly<LogConfig>;
  readonly state: LogState;
};

/**
 * Append a new entry to the trace and fan it out to every sink in order.
 *
 * @param state - The mutable log state to append to.
 * @param level - Severity level for the entry.
 * @param event - Event identifier.
 * @param data - Optional structured payload.
 * @example
 * ```ts
 * append(state, "info", "content:ready", { count: 12 });
 * ```
 */
function append(state: LogState, level: LogLevel, event: string, data?: unknown): void {
  const entry: LogEntry = { level, event, data, ts: Date.now() };
  const entries = state.entries;

  if (entries.length >= TRACE_HELD) {
    // Drop the oldest half in place: the array stays oldest first for a live expect(), and nothing is allocated.
    entries.copyWithin(0, entries.length - TRACE_KEPT);
    entries.length = TRACE_KEPT;
  }

  entries.push(entry);
  state.snapshot = undefined;
  for (const sink of state.sinks) {
    sink.write(entry);
  }
}

/**
 * Tests whether a value is a non-null, non-array plain object.
 *
 * @param value - The value to test.
 * @returns `true` when `value` is a non-null object that is not an array.
 * @example
 * ```ts
 * isPlainObject({ a: 1 }); // true
 * isPlainObject([1]); // false
 * ```
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A cause that is not an `Error`, as a value of its own: a primitive as it is, anything else as a JSON copy, so a
 * later change of the object does not reach the entry and a sink that writes JSON never meets a cycle. A value with
 * no JSON form becomes its string.
 *
 * @param cause - The cause.
 * @returns The value recorded.
 * @example
 * ```ts
 * causeValue({ code: 7 }); // { code: 7 }, a copy
 * causeValue(404); // 404
 * ```
 */
function causeValue(cause: unknown): unknown {
  if (cause === null || typeof cause !== "object") return cause;

  try {
    // eslint-disable-next-line unicorn/prefer-structured-clone -- the copy must be JSON: structuredClone keeps a cycle.
    return JSON.parse(JSON.stringify(cause)) as unknown;
  } catch {
    return String(cause);
  }
}

/**
 * Record an `Error` as plain fields: its `name`, `message` and `stack`, and its
 * `cause` when it has one. A cause that is an `Error` is recorded the same way,
 * up to {@link CAUSE_DEPTH} levels; any other cause through {@link causeValue}.
 *
 * @param error - The error.
 * @param depth - How many causes deep this error sits.
 * @returns The record.
 * @example
 * ```ts
 * errorRecord(new TypeError("bad"), 0); // { name: "TypeError", message: "bad", stack: "TypeError: bad\n    at ..." }
 * ```
 */
function errorRecord(error: Error, depth: number): ErrorRecord {
  const record: ErrorRecord = { name: error.name, message: error.message, stack: error.stack };

  if (error.cause === undefined || depth >= CAUSE_DEPTH) return record;

  record.cause =
    error.cause instanceof Error ? errorRecord(error.cause, depth + 1) : causeValue(error.cause);

  return record;
}

/**
 * Merge an `Error`'s `name`/`message`/`stack`/`cause` into `data` under an `error` key. The
 * `error` field is always preserved; only a plain object `data` contributes its
 * keys. Non-plain-object `data` (arrays and primitives) is replaced by `{}` —
 * its original value is not retained — so the merge target is always a record.
 *
 * @param data - Original payload (any shape).
 * @param error - The originating error to merge.
 * @returns A new object carrying any plain-object keys plus the `error` field.
 * @example
 * ```ts
 * mergeError({ target: "cf" }, new Error("boom"));
 * // { target: "cf", error: { name: "Error", message: "boom", stack: "..." } }
 * ```
 */
function mergeError(data: unknown, error: Error): Record<string, unknown> {
  const base = isPlainObject(data) ? data : {};
  return { ...base, error: errorRecord(error, 0) };
}

/**
 * Create the log plugin API surface injected as `ctx.log` / `app.log`.
 *
 * @param ctx - Core plugin context (`{ config, state }`).
 * @returns The {@link LogApi} bound to `ctx.state`.
 * @example
 * ```ts
 * const log = createLogApi(ctx);
 * log.info("content:ready", { articleCount: 12 });
 * ```
 */
export function createLogApi(ctx: LogContext): LogApi {
  const { state } = ctx;
  return {
    /**
     * Append an `info` entry and fan it out to every sink.
     *
     * @param event - Event identifier (convention: `domain:action`).
     * @param data - Optional structured payload.
     * @example
     * ```ts
     * log.info("content:ready", { count: 12 });
     * ```
     */
    info(event: string, data?: unknown): void {
      append(state, "info", event, data);
    },
    /**
     * Append a `debug` entry and fan it out to every sink.
     *
     * @param event - Event identifier (convention: `domain:action`).
     * @param data - Optional structured payload.
     * @example
     * ```ts
     * log.debug("router:match", { path: "/blog/" });
     * ```
     */
    debug(event: string, data?: unknown): void {
      append(state, "debug", event, data);
    },
    /**
     * Append a `warn` entry and fan it out to every sink.
     *
     * @param event - Event identifier (convention: `domain:action`).
     * @param data - Optional structured payload.
     * @example
     * ```ts
     * log.warn("build:skip", { reason: "no sitemap" });
     * ```
     */
    warn(event: string, data?: unknown): void {
      append(state, "warn", event, data);
    },
    /**
     * Append an `error` entry. When `error` is provided, its `name`/`message`/`stack`
     * and `cause` are merged into `data` under an `error` key (existing keys
     * preserved); otherwise `data` is recorded as-is.
     *
     * @param event - Event identifier (convention: `domain:action`).
     * @param data - Optional structured payload.
     * @param error - Optional originating Error to merge into `data`.
     * @example
     * ```ts
     * log.error("deploy:failed", { target: "cf" }, err);
     * ```
     */
    error(event: string, data?: unknown, error?: Error): void {
      append(state, "error", event, error === undefined ? data : mergeError(data, error));
    },
    /**
     * Return a frozen snapshot of the entries the trace holds, oldest first. One snapshot serves every call until
     * the next entry or reset, so a reader polling a quiet log copies nothing.
     *
     * @returns A readonly, frozen copy of the recorded entries.
     * @example
     * ```ts
     * const entries = log.trace();
     * ```
     */
    trace(): readonly LogEntry[] {
      state.snapshot ??= Object.freeze([...state.entries]);

      return state.snapshot;
    },
    /**
     * Return a fluent assertion chain bound to the live entries array.
     *
     * @returns A fresh {@link ExpectChain} reading `state.entries` live.
     * @example
     * ```ts
     * log.expect().toHaveEvent("build:complete");
     * ```
     */
    expect(): ExpectChain {
      return createExpectChain(state.entries);
    },
    /**
     * Register an additional output sink at runtime.
     *
     * @param sink - The sink to add to the fan-out list.
     * @example
     * ```ts
     * log.addSink({ write: (e) => stream.write(JSON.stringify(e)) });
     * ```
     */
    addSink(sink: LogSink): void {
      state.sinks.push(sink);
    },
    /**
     * Clear all recorded entries while keeping registered sinks.
     *
     * @example
     * ```ts
     * log.reset();
     * ```
     */
    reset(): void {
      state.entries.length = 0;
      state.snapshot = undefined;
    },
    /**
     * Remove all registered output sinks; the in-memory trace (`entries`) is
     * unaffected, so `trace()`/`expect()` keep working.
     *
     * @example
     * ```ts
     * log.clearSinks();
     * log.addSink(brandedSink()); // from @moku-labs/common/cli
     * ```
     */
    clearSinks(): void {
      state.sinks.length = 0;
    }
  };
}
