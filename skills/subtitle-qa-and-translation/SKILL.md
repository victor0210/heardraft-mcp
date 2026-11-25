---
name: subtitle-qa-and-translation
description: Audit SRT or VTT subtitle files from HearDraft for overlapping cues, timing gaps, long lines, and reading speed before or after multilingual translation.
---

# Subtitle QA and Translation

Use this skill when reviewing `.srt` or `.vtt` caption files (original or translated) prior to publishing on YouTube, uploading to an NLE, or burning into MP4 in HearDraft Subtitle Studio.

## Workflow

1. **Run automated cue diagnostics**:
   - Call `heardraft_inspect_subtitles` on the `.srt` or `.vtt` file.
   - Review every returned issue:
     - `ERROR` (`INVALID_TIMECODE`, `NON_POSITIVE_DURATION`, `OVERLAPPING_CUES`): must be resolved before publishing or MP4 export.
     - `WARNING` (`EMPTY_CUE`, `LONG_LINE` > 42 chars, `HIGH_READING_SPEED` > 22 chars/sec): fix line wrapping or split/tighten phrasing while keeping timing intact.
2. **When translating captions**:
   - Never merge, drop, renumber, or drift cue timecodes unless intentionally adjusting cue boundaries.
   - Keep translated phrasing concise enough to read comfortably within the cue duration; split long sentences cleanly across two lines at natural clause breaks.
   - Preserve proper nouns, numbers, units, and right-to-left punctuation where applicable.
3. **Re-verify output**:
   - Run `heardraft_inspect_subtitles` again on the revised subtitle text to confirm zero errors and clean line lengths, or convert between `.srt` and `.vtt` using `heardraft_convert_transcript`.

## Guardrails

- Never drop cue timestamps or alter cue count during translation unless the user asks for re-segmentation.
- Note any timing issues that require listening back to the video in HearDraft Subtitle Studio (`https://heardraft.com/tools/subtitle-editor`).
