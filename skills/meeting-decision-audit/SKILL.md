---
name: meeting-decision-audit
description: Extract confirmed decisions, open questions, and action items from a saved meeting transcript exported from HearDraft (or submitted via API v1), preserving timestamps for audio verification.
---

# Meeting Decision Audit

Use this skill when turning a saved Zoom, Google Meet, or offline meeting transcript into an accurate follow-up recap.

## Workflow

1. **Ingest the transcript**:
   - Use `heardraft_submit_transcription` if starting from a local recording with an annual HearDraft API key, or inspect exported `.json`/`.srt`/`.vtt`/`.md`/`.txt` files using `heardraft_search_exported_transcripts` and `heardraft_convert_transcript`.
2. **Audit commitments carefully**:
   - Separate **Confirmed decisions**, **Tentative suggestions / open questions**, and **Proposed action items**.
   - For every action item, record `Action | Owner (or "Unassigned — verify") | Target date (or "Not stated") | Source timestamp`.
   - Never guess an owner or deadline that was not explicitly spoken in the transcript.
3. **Highlight lines to replay before sending**:
   - Flag passages with conditional language ("maybe", "let's revisit", "if we can"), unattributed pronouns ("we should send that"), or dates/prices so the user can click that timestamp in HearDraft to hear how it was actually said.

## Guardrails

- Never present an unconfirmed brainstorm as a committed decision.
- Keep exact timestamps attached to every decision and action item.
