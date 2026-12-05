/**
 * Warm `agy` CLI stream-json session runner.
 *
 * Security & compatibility constraints:
 * - Never spawns `agy models` headlessly (blocks waiting for a TTY).
 * - Never passes `--dangerously-skip-permissions`.
 * - Zero third-party dependencies (Node.js built-ins only).
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

const ABORT_KILL_TIMEOUT_MS = 1500;
const STOP_KILL_TIMEOUT_MS = 1000;

/**
 * Builds deterministic CLI arguments for headless stream-json mode.
 * @param {{ conversationId?: string }} [options]
 * @returns {string[]}
 */
export function buildAgyArgs({ conversationId } = {}) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (typeof conversationId === 'string' && conversationId.trim().length > 0) {
    args.push('--conversation', conversationId.trim());
  }
  return args;
}

/**
 * Formats a user prompt turn as NDJSON for `agy --input-format stream-json`.
 * @param {string} content
 * @returns {string}
 */
export function formatUserTurnMessage(content) {
  return `${JSON.stringify({ event: 'user', message: { content: String(content) } })}\n`;
}

/**
 * Parses and normalizes a single NDJSON line emitted by `agy --output-format stream-json`.
 * @param {string} line
 * @returns {{ kind: string, payload: Record<string, unknown> }}
 */
function parseOutputLine(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'raw_output', payload: { line } };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'raw_output', payload: { line } };
  }

  const eventType =
    typeof parsed.event === 'string'
      ? parsed.event
      : typeof parsed.type === 'string'
        ? parsed.type
        : '';

  if (eventType === 'init') {
    const initData =
      parsed.init && typeof parsed.init === 'object' ? parsed.init : {};
    const conversationId =
      typeof parsed.conversation_id === 'string' && parsed.conversation_id.trim()
        ? parsed.conversation_id.trim()
        : typeof initData.conversation_id === 'string' && initData.conversation_id.trim()
          ? initData.conversation_id.trim()
          : null;
    return {
      kind: 'init',
      payload: {
        conversationId,
        cwd: typeof initData.cwd === 'string' ? initData.cwd : null,
        tools: Array.isArray(initData.tools) ? initData.tools : [],
        permissionMode:
          typeof initData.permission_mode === 'string'
            ? initData.permission_mode
            : null,
        raw: parsed,
      },
    };
  }

  if (eventType === 'step_update') {
    const stepData =
      parsed.step_update && typeof parsed.step_update === 'object'
        ? parsed.step_update
        : parsed;
    return {
      kind: 'step_update',
      payload: {
        stepIndex: stepData.step_index ?? parsed.step_index ?? null,
        state:
          typeof stepData.state === 'string'
            ? stepData.state
            : typeof parsed.state === 'string'
              ? parsed.state
              : 'ACTIVE',
        stepType:
          typeof stepData.step_type === 'string'
            ? stepData.step_type
            : typeof parsed.step_type === 'string'
              ? parsed.step_type
              : null,
        textDelta:
          typeof stepData.text_delta === 'string'
            ? stepData.text_delta
            : typeof parsed.text_delta === 'string'
              ? parsed.text_delta
              : '',
        toolName:
          typeof stepData.tool_name === 'string'
            ? stepData.tool_name
            : typeof parsed.tool_name === 'string'
              ? parsed.tool_name
              : null,
        toolInfo: stepData.tool_info ?? parsed.tool_info ?? null,
        durationSeconds:
          typeof stepData.duration_seconds === 'number'
            ? stepData.duration_seconds
            : typeof parsed.duration_seconds === 'number'
              ? parsed.duration_seconds
              : null,
        usage: stepData.usage ?? parsed.usage ?? null,
        raw: parsed,
      },
    };
  }

  if (eventType === 'result') {
    const resultData =
      parsed.result && typeof parsed.result === 'object'
        ? parsed.result
        : parsed;
    const rawConvId =
      typeof resultData.conversation_id === 'string' && resultData.conversation_id.trim()
        ? resultData.conversation_id.trim()
        : typeof parsed.conversation_id === 'string' && parsed.conversation_id.trim()
          ? parsed.conversation_id.trim()
          : null;
    return {
      kind: 'result',
      payload: {
        conversationId: rawConvId,
        status:
          typeof resultData.status === 'string'
            ? resultData.status
            : typeof parsed.status === 'string'
              ? parsed.status
              : 'ok',
        response:
          typeof resultData.response === 'string'
            ? resultData.response
            : typeof parsed.response === 'string'
              ? parsed.response
              : '',
        durationSeconds:
          typeof resultData.duration_seconds === 'number'
            ? resultData.duration_seconds
            : typeof parsed.duration_seconds === 'number'
              ? parsed.duration_seconds
              : null,
        numTurns:
          typeof resultData.num_turns === 'number'
            ? resultData.num_turns
            : typeof parsed.num_turns === 'number'
              ? parsed.num_turns
              : null,
        usage: resultData.usage ?? parsed.usage ?? null,
        raw: parsed,
      },
    };
  }

  if (eventType === 'error') {
    const errObj =
      parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
    return {
      kind: 'error_event',
      payload: {
        message: String(
          errObj?.message ??
            parsed.message ??
            (typeof parsed.error === 'string' ? parsed.error : null) ??
            'Agent error'
        ),
        raw: parsed,
      },
    };
  }

  return { kind: 'raw_output', payload: { line, raw: parsed } };
}

/**
 * Manages a warm bidirectional `agy` stream-json child process.
 */
export class AgySessionRunner extends EventEmitter {
  /**
   * @param {{
   *   conversationId?: string | null,
   *   cwd?: string,
   *   agyBinary?: string,
   *   spawnFn?: typeof spawn,
   *   extraArgs?: string[],
   * }} [options]
   */
  constructor(options = {}) {
    super();
    this.conversationId = options.conversationId ?? null;
    this.cwd = options.cwd ?? process.cwd();
    this.agyBinary = options.agyBinary ?? (process.env.ANTIGRAVITY_AGY_BIN || 'agy');
    this.spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawn;
    this.extraArgs = Array.isArray(options.extraArgs) ? [...options.extraArgs] : [];
    this.running = false;
    this.busy = false;
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    /** @type {readline.Interface | null} */
    this.stdoutRl = null;
  }

  /**
   * Returns the CLI arguments that will be used when starting the session.
   * @returns {string[]}
   */
  getSpawnArgs() {
    return [
      ...this.extraArgs,
      ...buildAgyArgs({
        conversationId: this.conversationId ?? undefined,
      }),
    ];
  }

  /**
   * Starts the warm `agy` stream-json child process if not already running.
   * @returns {Promise<void>}
   */
  async start() {
    if (this.running && this.child) {
      return;
    }

    const args = this.getSpawnArgs();
    const child = this.spawnFn(this.agyBinary, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.child = child;
    this.running = true;

    if (child.stdout) {
      const rl = readline.createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      this.stdoutRl = rl;

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        const event = parseOutputLine(trimmed);
        if (event.kind === 'init') {
          if (event.payload.conversationId) {
            this.conversationId = event.payload.conversationId;
          }
          this.emit('init', {
            ...event.payload,
            conversationId: this.conversationId,
          });
          return;
        }
        if (event.kind === 'step_update') {
          this.emit('step_update', event.payload);
          return;
        }
        if (event.kind === 'result') {
          this.busy = false;
          if (event.payload.conversationId) {
            this.conversationId = event.payload.conversationId;
          }
          this.emit('result', {
            ...event.payload,
            conversationId: this.conversationId,
          });
          return;
        }
        if (event.kind === 'error_event') {
          this.busy = false;
          this.emit('error_event', event.payload);
          return;
        }
        this.emit('raw_output', event.payload);
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        this.emit('stderr', String(chunk));
      });
    }

    child.on('error', (err) => {
      const wasActive = this.child === child;
      if (wasActive) {
        this.stdoutRl?.close();
        this.stdoutRl = null;
        this.running = false;
        this.busy = false;
        this.child = null;
      }
      this.emit('process_error', {
        code: typeof err?.code === 'string' ? err.code : 'SPAWN_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    });

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.stdoutRl?.close();
        this.stdoutRl = null;
        this.running = false;
        this.busy = false;
        this.child = null;
      }
      this.emit('exit', { code, signal });
    });
  }

  /**
   * Submits a prompt turn to the warm `agy` process, starting it if needed.
   * @param {string} content
   * @returns {Promise<void>}
   */
  async sendTurn(content) {
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('INVALID_PROMPT: Prompt content must be a non-empty string.');
    }
    if (this.busy) {
      throw new Error('TURN_IN_PROGRESS');
    }

    if (!this.running || !this.child) {
      await this.start();
    }

    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('RUNNER_NOT_READY: agy stdin stream is unavailable.');
    }

    this.busy = true;
    const payload = formatUserTurnMessage(content);

    await new Promise((resolve, reject) => {
      this.child.stdin.write(payload, 'utf8', (err) => {
        if (err) {
          this.busy = false;
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  /**
   * Interrupts an active turn while preserving `conversationId` for resumption.
   * @returns {Promise<void>}
   */
  async abortTurn() {
    const child = this.child;
    if (!child) {
      this.busy = false;
      return;
    }

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        child.off('exit', done);
        if (this.child === child) {
          this.stdoutRl?.close();
          this.stdoutRl = null;
          this.running = false;
          this.child = null;
        }
        this.busy = false;
        resolve();
      };

      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore already-exited processes.
        }
        done();
      }, ABORT_KILL_TIMEOUT_MS);
      killTimer.unref();

      child.once('exit', done);

      try {
        if (process.platform === 'win32') {
          child.kill();
        } else {
          child.kill('SIGINT');
        }
      } catch {
        done();
      }
    });
  }

  /**
   * Gracefully stops the active `agy` child process (when running).
   * @returns {Promise<void>}
   */
  async stop() {
    const child = this.child;
    if (!child) {
      this.stdoutRl?.close();
      this.stdoutRl = null;
      this.running = false;
      this.busy = false;
      return;
    }

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        child.off('exit', done);
        if (this.child === child) {
          this.stdoutRl?.close();
          this.stdoutRl = null;
          this.running = false;
          this.busy = false;
          this.child = null;
        }
        resolve();
      };

      const killTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Ignore already-exited processes.
        }
        done();
      }, STOP_KILL_TIMEOUT_MS);
      killTimer.unref();

      child.once('exit', done);

      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        } else {
          child.kill();
        }
      } catch {
        done();
      }
    });
  }
}
