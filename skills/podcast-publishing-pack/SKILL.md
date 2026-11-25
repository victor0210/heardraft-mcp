---
name: podcast-publishing-pack
description: Turn a HearDraft podcast episode transcript (.json, .srt, .vtt, or audio via API v1) into timestamped chapters, show notes, verified guest pull-quotes, and QA-checked captions.
---

# Podcast Publishing Pack

Use this skill when a podcaster, producer, or content studio wants show notes, chapter markers, social quotes, and verified captions from one finished episode.

## Workflow

1. **Load or transcribe the episode**:
   - For annual-plan API users with a local audio file (`.mp3`, `.m4a`, `.wav`), call `heardraft_submit_transcription` (`wait: true`).
   - For exported HearDraft files (`.json`, `.srt`, `.vtt`), normalize to readable timestamped Markdown via `heardraft_convert_transcript` (`outputFormat: "markdown"`).
2. **Validate captions if publishing video/clips**:
   - When `.srt` or `.vtt` is present, run `heardraft_inspect_subtitles` first to flag overlapping cues, reading speed > 22 chars/sec, or lines > 42 chars.
3. **Generate the publishing pack**:
   - **Episode summary** (60–90 words, concrete topics rather than hype).
   - **Timestamped chapters** (`00:00 Intro`, `04:18 ...`) aligned strictly to actual segment timestamps from the transcript.
   - **3–5 verified pull-quotes** with speaker attribution and exact `[MM:SS]` cue times so the host can replay and confirm wording before posting clips.
   - **Clean show notes links/entities placeholder list** for any tools, books, or names mentioned in the audio (marked `[Verify spelling in HearDraft playback]` if uncertain).

## Guardrails

- Never round or fabricate chapter timestamps—derive every timestamp from the transcript segments.
- Do not silently paraphrase a quote and present it in quotation marks as verbatim.
