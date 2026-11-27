import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HearDraftApiClient, HearDraftApiError } from '../src/api-client.js';
import { convertTranscript, parseSubtitleFile, searchTranscripts } from '../src/local-transcript.js';
import { HearDraftMcpServer, MCP_PROTOCOL_VERSION, MCP_TOOLS } from '../src/server.js';

test('MCP JSON-RPC lifecycle handles initialize, notifications, ping, and tools/list', async () => {
  const server = new HearDraftMcpServer(new HearDraftApiClient({ apiKey: undefined }));

  const init = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init?.id, 1);
  assert.deepEqual((init?.result as { protocolVersion: string }).protocolVersion, MCP_PROTOCOL_VERSION);

  const notif = await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif, null);

  const ping = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(ping?.result, {});

  const list = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const tools = (list?.result as { tools: typeof MCP_TOOLS }).tools;
  assert.equal(tools.length, 5);
  assert.deepEqual(
    tools.map(t => t.name),
    [
      'heardraft_submit_transcription',
      'heardraft_get_transcription',
      'heardraft_search_exported_transcripts',
      'heardraft_inspect_subtitles',
      'heardraft_convert_transcript',
    ],
  );
});

test('parseSubtitleFile detects overlapping cues, non-positive durations, long lines, and fast reading speeds', () => {
  const srt = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    'Clean short cue.',
    '',
    '2',
    '00:00:02,500 --> 00:00:03,200',
    'This single line intentionally has far more than forty-two characters for reading speed and wrap checks.',
    '',
    '3',
    '00:00:05,000 --> 00:00:05,000',
    'Zero duration cue.',
    '',
    '4',
    '00:00:06,000 --> 00:00:07,000',
    '',
  ].join('\n');

  const inspected = parseSubtitleFile(srt, 'srt');
  assert.equal(inspected.format, 'srt');
  assert.equal(inspected.cueCount, 4);
  const codes = new Set(inspected.issues.map(issue => issue.code));
  assert.ok(codes.has('OVERLAPPING_CUES'));
  assert.ok(codes.has('LONG_LINE'));
  assert.ok(codes.has('HIGH_READING_SPEED'));
  assert.ok(codes.has('NON_POSITIVE_DURATION'));
  assert.ok(codes.has('EMPTY_CUE'));
});

test('convertTranscript converts HearDraft JSON and API responses to Markdown, TXT, SRT, and VTT', () => {
  const apiJson = JSON.stringify({
    id: '8b1e23fa-4c2b-4a8e-9b19-1d63df06a012',
    status: 'ready',
    result: {
      durationSeconds: 15,
      segments: [
        { startMs: 1200, endMs: 4500, speaker: 'Maya', text: 'Let us confirm the launch date.' },
        { startMs: 5000, endMs: 9000, speaker: 'Alex', text: 'Friday afternoon works for our team.' },
      ],
    },
  });

  const md = convertTranscript({ content: apiJson, inputFormat: 'json', outputFormat: 'markdown' });
  assert.match(md, /\*\*\[00:01\] Maya:\*\* Let us confirm the launch date\./);
  assert.match(md, /\*\*\[00:05\] Alex:\*\* Friday afternoon works for our team\./);

  const srt = convertTranscript({ content: apiJson, inputFormat: 'json', outputFormat: 'srt' });
  assert.match(srt, /00:00:01,200 --> 00:00:04,500/);

  const vtt = convertTranscript({ content: srt, inputFormat: 'srt', outputFormat: 'vtt' });
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.match(vtt, /00:00:05\.000 --> 00:00:09\.000/);

  const txt = convertTranscript({ content: apiJson, inputFormat: 'json', outputFormat: 'txt' });
  assert.equal(txt, 'Maya: Let us confirm the launch date.\nAlex: Friday afternoon works for our team.');
});

test('searchTranscripts searches local JSON/SRT/MD exports safely and ignores hidden files and outside symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'heardraft-mcp-search-'));
  const outside = mkdtempSync(join(tmpdir(), 'heardraft-mcp-outside-'));
  try {
    mkdirSync(join(root, 'study'), { recursive: true });
    writeFileSync(
      join(root, 'study', 'p01.json'),
      JSON.stringify({
        segments: [
          { startMs: 10_000, endMs: 14_000, speaker: 'P01', text: 'We stopped using meeting bots with external clients.' },
          { startMs: 15_000, endMs: 19_000, speaker: 'Interviewer', text: 'What happened next?' },
        ],
      }),
    );
    writeFileSync(
      join(root, 'clip.srt'),
      '1\n00:01:02,000 --> 00:01:05,000\nMeeting bots felt intrusive during interviews.\n',
    );
    writeFileSync(join(root, '.secret.txt'), 'meeting bots hidden file should be ignored');
    writeFileSync(join(outside, 'leak.txt'), 'meeting bots outside root should not leak');
    symlinkSync(join(outside, 'leak.txt'), join(root, 'leak.txt'));

    const found = searchTranscripts({ directory: root, query: 'meeting bots' });
    assert.equal(found.searchedFiles, 2);
    assert.equal(found.totalMatches, 2);
    assert.equal(found.matches[0]?.file, 'clip.srt');
    assert.equal(found.matches[0]?.timestamp, '01:02');
    assert.equal(found.matches[1]?.file, join('study', 'p01.json'));
    assert.equal(found.matches[1]?.speaker, 'P01');
    assert.equal(found.matches[1]?.timestamp, '00:10');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('HearDraftApiClient surfaces annual-plan 403 clearly and polls tasks until ready', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'heardraft-mcp-api-'));
  try {
    const audioPath = join(dir, 'sample.mp3');
    writeFileSync(audioPath, Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00]));

    const missingKeyClient = new HearDraftApiClient({ apiKey: undefined });
    await assert.rejects(
      () => missingKeyClient.submitTranscription({ filePath: audioPath }),
      (err: unknown) => err instanceof HearDraftApiError && err.code === 'MISSING_API_KEY' && /annual/i.test(err.message),
    );

    const annualRequiredClient = new HearDraftApiClient({
      apiKey: 'hd_live_000000000000000000000000.test',
      fetchImpl: async () => new Response(JSON.stringify({ code: 'ANNUAL_PLAN_REQUIRED', message: 'An active annual plan is required.' }), { status: 403 }),
    });
    await assert.rejects(
      () => annualRequiredClient.submitTranscription({ filePath: audioPath }),
      (err: unknown) => err instanceof HearDraftApiError && err.status === 403 && /annual/i.test(err.message),
    );

    let polls = 0;
    let seenHeaders: Record<string, string> = {};
    let seenUrl = '';
    const okClient = new HearDraftApiClient({
      apiKey: 'hd_live_000000000000000000000000.test',
      baseUrl: 'https://heardraft.com',
      fetchImpl: async (input, init) => {
        const url = input instanceof URL ? input.href : String(input);
        if (init?.method === 'POST') {
          seenUrl = url;
          seenHeaders = Object.fromEntries(new Headers(init.headers).entries());
          return new Response(
            JSON.stringify({
              id: '8b1e23fa-4c2b-4a8e-9b19-1d63df06a012',
              sourceId: '1f9c2810-79a4-4f25-8f55-c2e60ad1a4be',
              status: 'queued',
              expiresAt: null,
              result: null,
              error: null,
            }),
            { status: 202 },
          );
        }
        polls++;
        return new Response(
          JSON.stringify({
            id: '8b1e23fa-4c2b-4a8e-9b19-1d63df06a012',
            sourceId: '1f9c2810-79a4-4f25-8f55-c2e60ad1a4be',
            status: polls >= 2 ? 'ready' : 'running',
            expiresAt: null,
            result: polls >= 2
              ? { text: 'Hello world.', durationSeconds: 1.5, segments: [{ text: 'Hello world.', startMs: 0, endMs: 1500 }] }
              : null,
            error: null,
          }),
          { status: 200 },
        );
      },
    });

    const server = new HearDraftMcpServer(okClient);
    const response = await server.handleMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'heardraft_submit_transcription',
        arguments: { filePath: audioPath, language: 'en', idempotencyKey: 'mcp-test-001', wait: true },
      },
    });
    assert.match(seenUrl, /^https:\/\/heardraft\.com\/api\/v1\/transcriptions\?filename=sample\.mp3&language=en$/);
    assert.equal(seenHeaders['content-type'], 'audio/mpeg');
    assert.equal(seenHeaders['content-length'], '5');
    assert.equal(seenHeaders['idempotency-key'], 'mcp-test-001');

    const toolText = ((response?.result as { content: { text: string }[] }).content[0]!).text;
    const task = JSON.parse(toolText) as { status: string; result: { text: string } };
    assert.equal(task.status, 'ready');
    assert.equal(task.result.text, 'Hello world.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('package.json and server.json match npm and MCP Registry schema constraints', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    name?: string;
    version?: string;
    mcpName?: string;
    publishConfig?: { access?: string; registry?: string };
  };
  const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8')) as {
    name?: string;
    version?: string;
    description?: string;
  };

  assert.equal(pkg.name, '@heardraft/mcp');
  assert.equal(pkg.mcpName, server.name);
  assert.equal(pkg.mcpName, 'com.heardraft/mcp');
  assert.equal(pkg.publishConfig?.access, 'public');
  assert.equal(pkg.publishConfig?.registry, 'https://registry.npmjs.org/');
  assert.equal(typeof server.description, 'string');
  assert.ok(server.description!.length >= 1 && server.description!.length <= 100);
  assert.equal(server.version, pkg.version);
});
