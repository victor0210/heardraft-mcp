import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { HearDraftApiClient, HearDraftApiError } from './api-client.js';
import { convertTranscript, parseSubtitleFile, searchTranscripts } from './local-transcript.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_SERVER_INFO = {
  name: 'heardraft-mcp',
  version: '0.1.0',
} as const;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null | undefined;
  method: string;
  params?: Record<string, unknown> | undefined;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: readonly string[];
    additionalProperties?: boolean;
  };
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'heardraft_submit_transcription',
    description:
      'Upload a local audio or video file (up to 100 MB) to HearDraft API v1 and optionally wait for transcript segments. Requires HEARDRAFT_API_KEY from an active annual HearDraft plan.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or relative path to the local audio/video file.' },
        language: { type: 'string', description: 'Optional spoken language code (e.g. en, ja, de, fr, es, zh) or "auto".' },
        idempotencyKey: { type: 'string', description: 'Optional idempotency key (8-128 chars: A-Za-z0-9._-).' },
        wait: { type: 'boolean', description: 'When true, poll until the transcription reaches ready or failed status (default true).' },
        timeoutSeconds: { type: 'integer', description: 'Maximum seconds to wait when wait=true (default 120).' },
      },
      required: ['filePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'heardraft_get_transcription',
    description:
      'Fetch the status and timestamped transcript segments for a HearDraft API v1 transcription task ID. Requires HEARDRAFT_API_KEY from an active annual HearDraft plan.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'UUID of the transcription task returned by heardraft_submit_transcription.' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'heardraft_search_exported_transcripts',
    description:
      'Search across locally exported HearDraft transcript and subtitle files (.json, .srt, .vtt, .md, .txt) inside a directory. Works offline with no API key.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Directory containing exported transcript or subtitle files.' },
        query: { type: 'string', description: 'Keyword or phrase to match across transcripts.' },
        caseSensitive: { type: 'boolean', description: 'Match exact letter casing (default false).' },
        maxResults: { type: 'integer', description: 'Maximum matches to return (1-200, default 25).' },
      },
      required: ['directory', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'heardraft_inspect_subtitles',
    description:
      'Validate a local .srt or .vtt subtitle file (or inline subtitle text) for overlapping cues, broken timecodes, empty cues, lines over 42 characters, and reading speeds over 22 chars/sec. Works offline with no API key.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to a local .srt or .vtt file.' },
        content: { type: 'string', description: 'Raw SRT or VTT subtitle text (alternative to filePath).' },
        format: { type: 'string', enum: ['srt', 'vtt'], description: 'Optional subtitle format override.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'heardraft_convert_transcript',
    description:
      'Convert an exported HearDraft JSON, SRT, or VTT transcript into timestamped Markdown, plain TXT, SRT, or VTT. Works offline with no API key.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to a local .json, .srt, or .vtt file.' },
        content: { type: 'string', description: 'Raw JSON, SRT, or VTT text (alternative to filePath).' },
        inputFormat: { type: 'string', enum: ['json', 'srt', 'vtt'], description: 'Input format (auto-inferred from filePath extension if omitted).' },
        outputFormat: { type: 'string', enum: ['markdown', 'txt', 'srt', 'vtt'], description: 'Desired output format.' },
      },
      required: ['outputFormat'],
      additionalProperties: false,
    },
  },
];

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Parameter "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function textResult(data: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

export class HearDraftMcpServer {
  private readonly client: HearDraftApiClient;

  constructor(client?: HearDraftApiClient) {
    this.client = client ?? new HearDraftApiClient({
      apiKey: process.env.HEARDRAFT_API_KEY,
      baseUrl: process.env.HEARDRAFT_BASE_URL,
    });
  }

  async callTool(name: string, rawArgs: Record<string, unknown> = {}) {
    try {
      switch (name) {
        case 'heardraft_submit_transcription': {
          const filePath = asString(rawArgs['filePath'], 'filePath');
          const language = optionalString(rawArgs['language']);
          const idempotencyKey = optionalString(rawArgs['idempotencyKey']);
          const wait = rawArgs['wait'] !== false;
          const timeoutSeconds = typeof rawArgs['timeoutSeconds'] === 'number' && Number.isFinite(rawArgs['timeoutSeconds'])
            ? Math.max(1, Math.min(900, Math.trunc(rawArgs['timeoutSeconds'])))
            : 120;

          const created = await this.client.submitTranscription({ filePath, language, idempotencyKey });
          if (!wait) {
            return textResult(created);
          }
          const completed = await this.client.waitForTranscription(created.id, {
            timeoutMs: timeoutSeconds * 1000,
          });
          return textResult(completed);
        }

        case 'heardraft_get_transcription': {
          const taskId = asString(rawArgs['taskId'], 'taskId');
          const task = await this.client.getTranscription(taskId);
          return textResult(task);
        }

        case 'heardraft_search_exported_transcripts': {
          const directory = asString(rawArgs['directory'], 'directory');
          const query = asString(rawArgs['query'], 'query');
          const caseSensitive = rawArgs['caseSensitive'] === true;
          const maxResults = typeof rawArgs['maxResults'] === 'number' ? rawArgs['maxResults'] : undefined;
          const result = searchTranscripts({ directory, query, caseSensitive, maxResults });
          return textResult(result);
        }

        case 'heardraft_inspect_subtitles': {
          const filePath = optionalString(rawArgs['filePath']);
          const inlineContent = typeof rawArgs['content'] === 'string' ? rawArgs['content'] : undefined;
          if (!filePath && inlineContent === undefined) {
            throw new Error('Provide either "filePath" or "content".');
          }
          const content = filePath ? await readFile(filePath, 'utf8') : inlineContent!;
          const rawFormat = optionalString(rawArgs['format']);
          const inferred = rawFormat === 'srt' || rawFormat === 'vtt'
            ? rawFormat
            : filePath && extname(filePath).toLowerCase() === '.vtt'
              ? 'vtt'
              : filePath && extname(filePath).toLowerCase() === '.srt'
                ? 'srt'
                : undefined;
          const inspection = parseSubtitleFile(content, inferred);
          return textResult(inspection);
        }

        case 'heardraft_convert_transcript': {
          const filePath = optionalString(rawArgs['filePath']);
          const inlineContent = typeof rawArgs['content'] === 'string' ? rawArgs['content'] : undefined;
          if (!filePath && inlineContent === undefined) {
            throw new Error('Provide either "filePath" or "content".');
          }
          const outputFormat = asString(rawArgs['outputFormat'], 'outputFormat');
          if (outputFormat !== 'markdown' && outputFormat !== 'txt' && outputFormat !== 'srt' && outputFormat !== 'vtt') {
            throw new Error('Parameter "outputFormat" must be one of: markdown, txt, srt, vtt.');
          }
          const rawInputFormat = optionalString(rawArgs['inputFormat']);
          const ext = filePath ? extname(filePath).toLowerCase() : '';
          const inputFormat = rawInputFormat ?? (ext === '.json' ? 'json' : ext === '.srt' ? 'srt' : ext === '.vtt' ? 'vtt' : undefined);
          if (inputFormat !== 'json' && inputFormat !== 'srt' && inputFormat !== 'vtt') {
            throw new Error('Specify "inputFormat" as json, srt, or vtt (or provide a .json/.srt/.vtt filePath).');
          }
          const content = filePath ? await readFile(filePath, 'utf8') : inlineContent!;
          const converted = convertTranscript({ content, inputFormat, outputFormat });
          return textResult(converted);
        }

        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    } catch (error) {
      const message = error instanceof HearDraftApiError
        ? `[${error.code}] ${error.message}`
        : error instanceof Error
          ? error.message
          : 'Unexpected MCP tool error.';
      return textResult({ error: message }, true);
    }
  }

  async handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request.' },
      };
    }

    const req = message as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined;
    const id = hasId ? (req.id ?? null) : null;

    if (typeof req.method !== 'string') {
      return hasId
        ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method.' } }
        : null;
    }

    if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
      return null;
    }

    if (!hasId) {
      return null;
    }

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
          },
          serverInfo: MCP_SERVER_INFO,
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = typeof params['name'] === 'string' ? params['name'] : '';
      const rawArgs = params['arguments'];
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? rawArgs as Record<string, unknown>
        : {};
      if (!toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Missing tool name.' },
        };
      }
      const result = await this.callTool(toolName, args);
      return {
        jsonrpc: '2.0',
        id,
        result,
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }
}
