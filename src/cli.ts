#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { HearDraftMcpServer, MCP_SERVER_INFO } from './server.js';

const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      `${MCP_SERVER_INFO.name} v${MCP_SERVER_INFO.version}`,
      '',
      'Model Context Protocol (stdio) server for HearDraft.',
      'Local transcript/subtitle tools run offline without an API key.',
      'Cloud transcription tools require HEARDRAFT_API_KEY from an active annual HearDraft plan.',
      '',
      'Environment variables:',
      '  HEARDRAFT_API_KEY   Workspace API key (optional; required only for cloud API v1 tools)',
      '  HEARDRAFT_BASE_URL  API base URL (defaults to https://heardraft.com)',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${MCP_SERVER_INFO.version}\n`);
  process.exit(0);
}

const server = new HearDraftMcpServer();
const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let chain: Promise<void> = Promise.resolve();

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(async () => {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const response = await server.handleMessage(parsed);
      if (response) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
    }
  });
});

rl.on('close', () => {
  void chain.finally(() => process.exit(0));
});
