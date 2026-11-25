import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';

export interface ParsedSegment {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  speaker?: string;
}

export interface SubtitleIssue {
  severity: 'error' | 'warning';
  cueIndex: number;
  code: 'NON_POSITIVE_DURATION' | 'OVERLAPPING_CUES' | 'EMPTY_CUE' | 'LONG_LINE' | 'HIGH_READING_SPEED' | 'INVALID_TIMECODE';
  message: string;
}

export interface SubtitleInspection {
  format: 'srt' | 'vtt';
  cueCount: number;
  totalDurationMs: number;
  cues: ParsedSegment[];
  issues: SubtitleIssue[];
}

export interface SearchMatch {
  file: string;
  location: string;
  timestamp?: string;
  speaker?: string;
  text: string;
  context: string;
}

export interface SearchResult {
  directory: string;
  query: string;
  searchedFiles: number;
  totalMatches: number;
  truncated: boolean;
  matches: SearchMatch[];
}

const SEARCHABLE_EXTENSIONS = new Set(['.json', '.srt', '.vtt', '.md', '.txt']);
const MAX_LOCAL_FILE_BYTES = 5 * 1024 * 1024;
const MAX_WALK_FILES = 500;

export function formatTimestamp(ms: number, style: 'hms' | 'srt' | 'vtt'): string {
  const safeMs = Math.max(0, Math.round(ms));
  const hours = Math.floor(safeMs / 3_600_000);
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000);
  const seconds = Math.floor((safeMs % 60_000) / 1000);
  const millis = safeMs % 1000;

  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const mmm = String(millis).padStart(3, '0');

  if (style === 'hms') {
    return hours > 0 ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
  }
  const sepChar = style === 'srt' ? ',' : '.';
  return `${hh}:${mm}:${ss}${sepChar}${mmm}`;
}

export function parseTimecodeToMs(raw: string): number | null {
  const cleaned = raw.trim().replace(',', '.');
  const parts = cleaned.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;

  const secPart = parts[parts.length - 1]!;
  const minPart = parts[parts.length - 2]!;
  const hourPart = parts.length === 3 ? parts[0]! : '0';

  if (!/^\d+$/.test(hourPart) || !/^\d{1,2}$/.test(minPart) || !/^\d{1,2}(?:\.\d{1,3})?$/.test(secPart)) {
    return null;
  }

  const hours = Number(hourPart);
  const minutes = Number(minPart);
  const [secWhole, secFrac = '0'] = secPart.split('.');
  const seconds = Number(secWhole);
  const millis = Number(secFrac.padEnd(3, '0'));

  if (minutes >= 60 || seconds >= 60) return null;
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

export function parseSubtitleFile(rawContent: string, requestedFormat?: 'srt' | 'vtt'): SubtitleInspection {
  const content = stripBom(rawContent).replace(/\r\n?/g, '\n');
  const trimmedHead = content.trimStart();
  const format: 'srt' | 'vtt' = requestedFormat ?? (/^WEBVTT(?:\s|$)/i.test(trimmedHead) ? 'vtt' : 'srt');
  const blocks = content.split(/\n{2,}/);
  const cues: ParsedSegment[] = [];
  const issues: SubtitleIssue[] = [];

  for (const block of blocks) {
    const lines = block.split('\n').map(line => line.trimEnd());
    const nonEmpty = lines.filter(line => line.trim().length > 0);
    if (nonEmpty.length === 0) continue;

    const first = nonEmpty[0]!.trim();
    if (format === 'vtt' && (/^WEBVTT(?:\s|$)/i.test(first) || /^(?:NOTE|STYLE|REGION)(?:\s|$)/i.test(first))) {
      continue;
    }

    let timingLineIndex = nonEmpty.findIndex(line => line.includes('-->'));
    if (timingLineIndex < 0) {
      if (/^\d+$/.test(first)) {
        issues.push({
          severity: 'error',
          cueIndex: Number(first),
          code: 'INVALID_TIMECODE',
          message: `Cue ${first} is missing a valid timing line.`,
        });
      }
      continue;
    }

    const timingLine = nonEmpty[timingLineIndex]!;
    const arrowParts = timingLine.split('-->');
    if (arrowParts.length !== 2) {
      issues.push({
        severity: 'error',
        cueIndex: cues.length + 1,
        code: 'INVALID_TIMECODE',
        message: `Malformed timecode line: "${timingLine}".`,
      });
      continue;
    }

    const startRaw = arrowParts[0]!.trim();
    const endRaw = arrowParts[1]!.trim().split(/\s+/)[0] ?? '';
    const startMs = parseTimecodeToMs(startRaw);
    const endMs = parseTimecodeToMs(endRaw);
    const explicitIndex = timingLineIndex > 0 && /^\d+$/.test(nonEmpty[0]!.trim()) ? Number(nonEmpty[0]!.trim()) : cues.length + 1;

    if (startMs === null || endMs === null) {
      issues.push({
        severity: 'error',
        cueIndex: explicitIndex,
        code: 'INVALID_TIMECODE',
        message: `Unreadable timecode in cue ${explicitIndex}: "${timingLine}".`,
      });
      continue;
    }

    const textLines = nonEmpty.slice(timingLineIndex + 1);
    const text = textLines.join('\n').trim();
    const cue: ParsedSegment = {
      index: explicitIndex,
      startMs,
      endMs,
      text,
    };

    const previous = cues[cues.length - 1];
    if (endMs <= startMs) {
      issues.push({
        severity: 'error',
        cueIndex: explicitIndex,
        code: 'NON_POSITIVE_DURATION',
        message: `Cue ${explicitIndex} ends at or before it starts (${startRaw} -> ${endRaw}).`,
      });
    }
    if (previous && startMs < previous.endMs) {
      issues.push({
        severity: 'error',
        cueIndex: explicitIndex,
        code: 'OVERLAPPING_CUES',
        message: `Cue ${explicitIndex} starts at ${formatTimestamp(startMs, format)} before cue ${previous.index} ends (${formatTimestamp(previous.endMs, format)}).`,
      });
    }
    if (!text) {
      issues.push({
        severity: 'warning',
        cueIndex: explicitIndex,
        code: 'EMPTY_CUE',
        message: `Cue ${explicitIndex} has no caption text.`,
      });
    } else {
      for (const line of textLines) {
        if (line.trim().length > 42) {
          issues.push({
            severity: 'warning',
            cueIndex: explicitIndex,
            code: 'LONG_LINE',
            message: `Cue ${explicitIndex} has a line with ${line.trim().length} characters (> 42).`,
          });
          break;
        }
      }
      const durationMs = endMs - startMs;
      if (durationMs >= 500) {
        const charsPerSec = text.replace(/\s+/g, ' ').length / (durationMs / 1000);
        if (charsPerSec > 22) {
          issues.push({
            severity: 'warning',
            cueIndex: explicitIndex,
            code: 'HIGH_READING_SPEED',
            message: `Cue ${explicitIndex} runs at ${charsPerSec.toFixed(1)} chars/sec (> 22 chars/sec).`,
          });
        }
      }
    }

    cues.push(cue);
  }

  const totalDurationMs = cues.reduce((max, cue) => Math.max(max, cue.endMs), 0);
  return {
    format,
    cueCount: cues.length,
    totalDurationMs,
    cues,
    issues,
  };
}

function parseJsonSegments(rawContent: string): ParsedSegment[] {
  const parsed = JSON.parse(stripBom(rawContent)) as unknown;
  let candidateList: unknown;
  if (Array.isArray(parsed)) {
    candidateList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj['segments'])) {
      candidateList = obj['segments'];
    } else if (Array.isArray(obj['passages'])) {
      candidateList = obj['passages'];
    } else if (obj['result'] && typeof obj['result'] === 'object' && Array.isArray((obj['result'] as Record<string, unknown>)['segments'])) {
      candidateList = (obj['result'] as Record<string, unknown>)['segments'];
    }
  }

  if (!Array.isArray(candidateList)) {
    throw new Error('JSON transcript must contain a segments array (or API v1 { result: { segments } }).');
  }

  return candidateList.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Segment at index ${idx} is not an object.`);
    }
    const seg = item as Record<string, unknown>;
    const text = typeof seg['text'] === 'string' ? seg['text'].trim() : '';
    const startMs = typeof seg['startMs'] === 'number' && Number.isFinite(seg['startMs']) ? Math.max(0, Math.round(seg['startMs'])) : 0;
    const endMs = typeof seg['endMs'] === 'number' && Number.isFinite(seg['endMs']) ? Math.max(startMs, Math.round(seg['endMs'])) : startMs;
    const speaker = typeof seg['speaker'] === 'string' && seg['speaker'].trim() ? seg['speaker'].trim() : undefined;
    return {
      index: idx + 1,
      startMs,
      endMs,
      text,
      ...(speaker !== undefined ? { speaker } : {}),
    };
  });
}

export function convertTranscript(input: {
  content: string;
  inputFormat: 'json' | 'srt' | 'vtt';
  outputFormat: 'markdown' | 'txt' | 'srt' | 'vtt';
}): string {
  const segments: ParsedSegment[] = input.inputFormat === 'json'
    ? parseJsonSegments(input.content)
    : parseSubtitleFile(input.content, input.inputFormat).cues;

  if (input.outputFormat === 'txt') {
    return segments
      .map(seg => (seg.speaker ? `${seg.speaker}: ${seg.text}` : seg.text))
      .filter(Boolean)
      .join('\n');
  }

  if (input.outputFormat === 'markdown') {
    return segments
      .filter(seg => seg.text.length > 0)
      .map(seg => {
        const ts = formatTimestamp(seg.startMs, 'hms');
        return seg.speaker
          ? `- **[${ts}] ${seg.speaker}:** ${seg.text}`
          : `- **[${ts}]** ${seg.text}`;
      })
      .join('\n');
  }

  if (input.outputFormat === 'srt') {
    return segments
      .map((seg, idx) => `${idx + 1}\n${formatTimestamp(seg.startMs, 'srt')} --> ${formatTimestamp(seg.endMs, 'srt')}\n${seg.text}`)
      .join('\n\n') + (segments.length > 0 ? '\n' : '');
  }

  const vttCues = segments
    .map(seg => `${formatTimestamp(seg.startMs, 'vtt')} --> ${formatTimestamp(seg.endMs, 'vtt')}\n${seg.text}`)
    .join('\n\n');
  return vttCues ? `WEBVTT\n\n${vttCues}\n` : 'WEBVTT\n';
}

function collectFiles(rootReal: string, current: string, collected: string[]): void {
  if (collected.length >= MAX_WALK_FILES) return;
  const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (collected.length >= MAX_WALK_FILES) return;
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const fullPath = join(current, entry.name);
    let realPath: string;
    try {
      realPath = realpathSync(fullPath);
    } catch {
      continue;
    }
    if (realPath !== rootReal && !realPath.startsWith(rootReal + sep)) continue;

    if (entry.isDirectory()) {
      collectFiles(rootReal, realPath, collected);
    } else if (entry.isFile() && SEARCHABLE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      const fileStat = statSync(realPath);
      if (fileStat.size <= MAX_LOCAL_FILE_BYTES) {
        collected.push(realPath);
      }
    }
  }
}

export function searchTranscripts(input: {
  directory: string;
  query: string;
  caseSensitive?: boolean | undefined;
  maxResults?: number | undefined;
}): SearchResult {
  const query = input.query.trim();
  if (!query) {
    throw new Error('query must be a non-empty string.');
  }
  const resolved = resolve(input.directory);
  const info = statSync(resolved, { throwIfNoEntry: false });
  if (!info || !info.isDirectory()) {
    throw new Error(`Directory not found: ${input.directory}`);
  }
  const rootReal = realpathSync(resolved);
  const maxResults = Math.min(200, Math.max(1, Math.trunc(input.maxResults ?? 25)));
  const needle = input.caseSensitive ? query : query.toLowerCase();

  const files: string[] = [];
  collectFiles(rootReal, rootReal, files);

  const matches: SearchMatch[] = [];
  let totalMatches = 0;

  for (const filePath of files) {
    const relPath = relative(rootReal, filePath);
    const ext = extname(filePath).toLowerCase();
    const raw = readFileSync(filePath, 'utf8');

    if (ext === '.json') {
      let segments: ParsedSegment[];
      try {
        segments = parseJsonSegments(raw);
      } catch {
        continue;
      }
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!;
        const hay = input.caseSensitive ? seg.text : seg.text.toLowerCase();
        if (!hay.includes(needle)) continue;
        totalMatches++;
        if (matches.length < maxResults) {
          const prev = segments[i - 1]?.text;
          const next = segments[i + 1]?.text;
          matches.push({
            file: relPath,
            location: `segment ${seg.index}`,
            timestamp: formatTimestamp(seg.startMs, 'hms'),
            ...(seg.speaker !== undefined ? { speaker: seg.speaker } : {}),
            text: seg.text,
            context: [prev, seg.text, next].filter(Boolean).join(' / '),
          });
        }
      }
      continue;
    }

    if (ext === '.srt' || ext === '.vtt') {
      const inspected = parseSubtitleFile(raw, ext === '.vtt' ? 'vtt' : 'srt');
      for (let i = 0; i < inspected.cues.length; i++) {
        const cue = inspected.cues[i]!;
        const singleLine = cue.text.replace(/\s+/g, ' ').trim();
        const hay = input.caseSensitive ? singleLine : singleLine.toLowerCase();
        if (!hay.includes(needle)) continue;
        totalMatches++;
        if (matches.length < maxResults) {
          const prev = inspected.cues[i - 1]?.text.replace(/\s+/g, ' ').trim();
          const next = inspected.cues[i + 1]?.text.replace(/\s+/g, ' ').trim();
          matches.push({
            file: relPath,
            location: `cue ${cue.index}`,
            timestamp: formatTimestamp(cue.startMs, 'hms'),
            text: singleLine,
            context: [prev, singleLine, next].filter(Boolean).join(' / '),
          });
        }
      }
      continue;
    }

    const lines = stripBom(raw).replace(/\r\n?/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line) continue;
      const hay = input.caseSensitive ? line : line.toLowerCase();
      if (!hay.includes(needle)) continue;
      totalMatches++;
      if (matches.length < maxResults) {
        const tsMatch = /\b(\d{1,2}:\d{2}(?::\d{2})?)\b/.exec(line);
        const prev = lines[i - 1]?.trim();
        const next = lines[i + 1]?.trim();
        matches.push({
          file: relPath,
          location: `line ${i + 1}`,
          ...(tsMatch?.[1] ? { timestamp: tsMatch[1] } : {}),
          text: line,
          context: [prev, line, next].filter(Boolean).join(' / '),
        });
      }
    }
  }

  return {
    directory: rootReal,
    query,
    searchedFiles: files.length,
    totalMatches,
    truncated: totalMatches > matches.length,
    matches,
  };
}
