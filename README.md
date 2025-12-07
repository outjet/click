# Bass Timing Trainer

A browser-based practice aid for bassists that pairs a steady metronome with live microphone input. It detects onsets from your playing, measures how early/on-time/late each note lands, and summarizes a short session with averages and variance.

## Running locally

```bash
npm install
npm run dev
# then open the printed localhost URL (allow microphone access)
```

## Features
- Web Audio metronome with accent on beat 1 and stable short-lookahead scheduling.
- Mic/input monitoring routed back to your headphones plus a live input level meter.
- Onset detection that compares each note to the nearest click and classifies it as early/on/late.
- Practice modes for sitting on the click, behind it, or ahead of it, each with a target offset window.
- Session stats: average offset, standard deviation (“tightness”), and hit distribution.

## Tweaking detection
- **ONSET_THRESHOLD** controls sensitivity; lower values trigger more easily.
- **ONSET_NOISE_FLOOR** filters out room noise.
- **TOLERANCE_MS** widens/narrows what counts as “on time.”

All constants live in `src/App.tsx` so you can quickly adjust them for your instrument and room.
