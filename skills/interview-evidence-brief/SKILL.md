---
name: interview-evidence-brief
description: Turn one or more HearDraft interview recordings or exported transcripts (.json, .srt, .vtt, .md, .txt) into a source-verified qualitative research brief with participant quotes, timestamps, and explicit gaps.
---

# Interview Evidence Brief

Use this skill when a researcher, product manager, journalist, or consultant wants findings synthesized from recorded interviews without losing traceability to the original recording.

## Workflow

1. **Gather source transcripts**:
   - If the user provides raw audio/video files and has `HEARDRAFT_API_KEY` configured (annual HearDraft plan), call `heardraft_submit_transcription` (`wait: true`) and save or convert the output with `heardraft_convert_transcript` (`outputFormat: "markdown"`).
   - Otherwise, ask the user for the folder containing transcripts exported from HearDraft (`JSON`, `Markdown`, `SRT`, `VTT`, or `TXT`) and inspect them with `heardraft_search_exported_transcripts`.
2. **Preserve source identity and timestamps**:
   - Assign a stable participant/source reference (filename or participant code such as `P01`) to every quote.
   - Keep exact timestamps (`[MM:SS]` or `[HH:MM:SS]`) next to each quoted line so reviewers can jump straight back to the audio in HearDraft to verify tone and wording.
3. **Structure the brief clearly**:
   - **Research question & sample scope**: State exactly how many recordings were analyzed and any missing/unasked interviews. Never represent one interviewee's comment as team-wide consensus.
   - **Key themes & evidence table**: Columns `Theme | Supporting count | Disagreement / Nuance | Verbatim quotes with source + timestamp`.
   - **Verification flags**: Call out ambiguous numbers, proper nouns, or fast crosstalk passages the human reviewer should replay in HearDraft before sharing externally.

## Guardrails

- Never invent timestamps, speaker names, or sample counts not present in the transcript files.
- Keep researcher interpretation visually separate from verbatim participant quotes.
- If a quote lacks speaker attribution in the export, mark speaker as `Unlabeled` and suggest renaming speakers in HearDraft.
