---
status: running
started: 2026-11-25T02:00:22.069Z
source: dream
hypothesis: Running the default model through claude-code/claude-opus-5-5
  instead of anthropic/claude-opus-5-5 serves the same model at the same input,
  cache-read and output prices, but cache writes cost $5.95 instead of $7.95 per
  million, so cost per package should drop with no change in the work.
expectedWeeklySaving: 450
qualityRisk: low
settings:
  model: claude-code/claude-opus-5-5
---
