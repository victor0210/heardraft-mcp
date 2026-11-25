import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';

export const DEFAULT_HEARDRAFT_BASE_URL = 'https://heardraft.com';
export const MAX_API_UPLOAD_BYTES = 100 * 1024 * 1024;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
};

export interface TranscriptSegment {
  text: string;
  startMs: number;
  endMs: number;
  speaker?: string | null;
}

export interface TranscriptionTask {
  id: string;
  sourceId: string;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'cancelled' | 'canceled' | string;
  expiresAt: string | null;
  result: {
    text: string;
    durationSeconds: number;
    segments: TranscriptSegment[];
  } | null;
  error: {
    code: string;
    message: string;
  } | null;
}

export class HearDraftApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HearDraftApiError';
  }
}

export interface HearDraftClientOptions {
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

function normalizeBaseUrl(raw?: string): string {
  const value = (raw || DEFAULT_HEARDRAFT_BASE_URL).trim();
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HearDraftApiError(400, 'INVALID_BASE_URL', 'HEARDRAFT_BASE_URL must use HTTP or HTTPS.');
  }
  return parsed.origin;
}

function parseErrorBody(payload: unknown): { code?: string; message?: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const record = payload as Record<string, unknown>;
  const nested = record['error'] && typeof record['error'] === 'object' ? record['error'] as Record<string, unknown> : undefined;
  const code = typeof record['code'] === 'string' ? record['code'] : typeof nested?.['code'] === 'string' ? nested['code'] : undefined;
  const message = typeof record['message'] === 'string' ? record['message'] : typeof nested?.['message'] === 'string' ? nested['message'] : undefined;
  return {
    ...(code !== undefined ? { code } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function mapHttpError(status: number, body: { code?: string; message?: string }): HearDraftApiError {
  const code = body.code ?? `HTTP_${status}`;
  if (status === 401) {
    return new HearDraftApiError(
      401,
      code,
      'Invalid or missing HearDraft API key. Create a workspace key in https://heardraft.com/app/developers/api and set HEARDRAFT_API_KEY.',
    );
  }
  if (status === 403) {
    return new HearDraftApiError(
      403,
      code,
      'HearDraft API v1 requires an active paid annual Starter or Team plan (or API access is disabled). Offline transcript and subtitle tools remain available without an API key.',
    );
  }
  if (status === 409) {
    return new HearDraftApiError(
      409,
      code,
      `Idempotency conflict or upload already in progress (${code}). Supply a fresh Idempotency-Key when submitting a different file.`,
    );
  }
  if (status === 413) {
    return new HearDraftApiError(413, code, 'File exceeds the 100 MB HearDraft API v1 upload limit.');
  }
  if (status === 429) {
    return new HearDraftApiError(429, code, 'HearDraft API rate limit exceeded (120 requests/minute). Wait briefly and retry.');
  }
  if (status === 503) {
    return new HearDraftApiError(503, code, `HearDraft transcription API or queue is temporarily unavailable (${code}).`);
  }
  return new HearDraftApiError(status, code, body.message || `HearDraft API request failed with HTTP ${status}.`);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function isTerminalTaskStatus(status: string): boolean {
  return status === 'ready' || status === 'failed' || status === 'cancelled' || status === 'canceled';
}

export class HearDraftApiClient {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HearDraftClientOptions = {}) {
    this.apiKey = options.apiKey?.trim() || undefined;
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private requireApiKey(): string {
    if (!this.apiKey) {
      throw new HearDraftApiError(
        401,
        'MISSING_API_KEY',
        'HEARDRAFT_API_KEY is not set. API v1 requires a workspace API key from an active annual HearDraft plan (https://heardraft.com/app/developers/api). Local transcript and subtitle tools work without an API key.',
      );
    }
    return this.apiKey;
  }

  async submitTranscription(input: {
    filePath: string;
    language?: string | undefined;
    idempotencyKey?: string | undefined;
  }): Promise<TranscriptionTask> {
    const apiKey = this.requireApiKey();
    const info = await stat(input.filePath).catch(() => null);
    if (!info || !info.isFile()) {
      throw new HearDraftApiError(400, 'FILE_NOT_FOUND', `Audio or video file not found: ${input.filePath}`);
    }
    if (info.size < 1) {
      throw new HearDraftApiError(400, 'EMPTY_FILE', 'Cannot upload an empty file.');
    }
    if (info.size > MAX_API_UPLOAD_BYTES) {
      throw new HearDraftApiError(413, 'INVALID_FILE_SIZE', 'File exceeds the 100 MB HearDraft API v1 upload limit.');
    }

    const filename = basename(input.filePath);
    if (filename.length > 160) {
      throw new HearDraftApiError(400, 'INVALID_FILENAME', 'Filename must be 160 characters or fewer.');
    }
    const ext = extname(filename).toLowerCase();
    const contentType = MIME_BY_EXTENSION[ext];
    if (!contentType) {
      throw new HearDraftApiError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        `Unsupported media extension "${ext || '(none)'}". Supported: ${Object.keys(MIME_BY_EXTENSION).join(', ')}.`,
      );
    }

    const key = input.idempotencyKey?.trim() || `mcp-${randomUUID()}`;
    if (!/^[A-Za-z0-9._-]{8,128}$/.test(key)) {
      throw new HearDraftApiError(
        400,
        'INVALID_IDEMPOTENCY_KEY',
        'idempotencyKey must be 8–128 characters containing letters, digits, dots, underscores, or hyphens.',
      );
    }

    const language = (input.language ?? 'auto').trim() || 'auto';
    const bytes = await readFile(input.filePath);
    const url = new URL('/api/v1/transcriptions', this.baseUrl);
    url.searchParams.set('filename', filename);
    url.searchParams.set('language', language);

    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': contentType,
        'Content-Length': String(bytes.byteLength),
        'Idempotency-Key': key,
      },
      body: bytes,
    });

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw mapHttpError(response.status, parseErrorBody(data));
    }
    return data as TranscriptionTask;
  }

  async getTranscription(taskId: string): Promise<TranscriptionTask> {
    const apiKey = this.requireApiKey();
    const trimmed = taskId.trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
      throw new HearDraftApiError(400, 'INVALID_TASK_ID', 'taskId must be a valid UUID.');
    }
    const url = new URL(`/api/v1/transcriptions/${trimmed}`, this.baseUrl);
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw mapHttpError(response.status, parseErrorBody(data));
    }
    return data as TranscriptionTask;
  }

  async waitForTranscription(
    taskId: string,
    options: { pollIntervalMs?: number | undefined; timeoutMs?: number | undefined } = {},
  ): Promise<TranscriptionTask> {
    const pollIntervalMs = Math.max(250, options.pollIntervalMs ?? 2000);
    const timeoutMs = Math.max(1000, options.timeoutMs ?? 120_000);
    const deadline = Date.now() + timeoutMs;

    let current = await this.getTranscription(taskId);
    while (!isTerminalTaskStatus(current.status)) {
      if (Date.now() >= deadline) {
        throw new HearDraftApiError(
          408,
          'POLL_TIMEOUT',
          `Task ${taskId} is still "${current.status}" after ${Math.round(timeoutMs / 1000)}s. Poll later with heardraft_get_transcription.`,
        );
      }
      await sleep(Math.min(pollIntervalMs, Math.max(50, deadline - Date.now())));
      current = await this.getTranscription(taskId);
    }
    return current;
  }
}
