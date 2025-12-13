import { motion, AnimatePresence } from 'framer-motion'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './App.css'

type PracticeModeKey = 'on' | 'behind' | 'ahead'
type PlaybackSource = 'click' | 'groove'

type HitClassification = 'early' | 'on-time' | 'late'

type NoteResult = {
  offsetMs: number
  classification: HitClassification
}

type GrooveNote = {
  startBeat: number
  durationBeats: number
  note: string
}

type Groove = {
  id: string
  name: string
  bpm: number
  bars: number
  description: string
  notes: GrooveNote[]
}

const practiceModes: Record<PracticeModeKey, { label: string; targetOffset: number; description: string }> = {
  on: { label: 'On the Click', targetOffset: 0, description: 'Zeroed around the metronome.' },
  behind: { label: 'Behind the Beat', targetOffset: 15, description: 'Lean slightly behind (+10 to +20 ms).' },
  ahead: { label: 'Ahead of the Beat', targetOffset: -15, description: 'Sit ahead of the click (-10 to -20 ms).' },
}

const METRONOME_LOOKAHEAD = 0.1 // seconds of scheduling window
const METRONOME_TICK_INTERVAL = 25 // scheduler interval in ms
const ONSET_NOISE_FLOOR = 0.012
const ONSET_THRESHOLD = 0.03
const ONSET_MIN_GAP = 0.18 // seconds
const ONSET_REARM_FRACTION = 0.38
const TOLERANCE_MS = 15
const CALIBRATION_BEATS = 60
const CALIBRATION_BPM = 90

function App() {
  const [bpm, setBpm] = useState(90)
  const [isRunning, setIsRunning] = useState(false)
  const [practiceMode, setPracticeMode] = useState<PracticeModeKey>('on')
  const [playbackSource, setPlaybackSource] = useState<PlaybackSource>('click')
  const [inputLevel, setInputLevel] = useState(0)
  const [noteResults, setNoteResults] = useState<NoteResult[]>([])
  const [lastOffset, setLastOffset] = useState<number | null>(null)
  const [micReady, setMicReady] = useState(false)
  const [calibrationOffset, setCalibrationOffset] = useState(0)
  const [isCalibrating, setIsCalibrating] = useState(false)
  const [calibrationCount, setCalibrationCount] = useState(0)
  const [calibrationSum, setCalibrationSum] = useState(0)
  const [pendingCalibrationStart, setPendingCalibrationStart] = useState(false)
  const [selectedGrooveId, setSelectedGrooveId] = useState('pocket-funk')
  const [isGrooveLooping, setIsGrooveLooping] = useState(false)
  const [grooveProgress, setGrooveProgress] = useState(0)
  const [grooveCountdown, setGrooveCountdown] = useState(0)

  const audioContextRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const mediaStreamSourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const monitorGainRef = useRef<GainNode | null>(null)
  const schedulerIdRef = useRef<number | undefined>(undefined)
  const nextNoteTimeRef = useRef(0)
  const beatCounterRef = useRef(0)
  const scheduledBeatsRef = useRef<number[]>([])
  const envelopeRef = useRef(0)
  const lastPeakRef = useRef(0)
  const lastOnsetTimeRef = useRef(0)
  const lastSampleAboveRef = useRef(false)
  const meterFrameRef = useRef<number | undefined>(undefined)
  const grooveSchedulerRef = useRef<number | undefined>(undefined)
  const nextGrooveTimeRef = useRef(0)
  const grooveLoopStartRef = useRef(0)
  const grooveVisualFrameRef = useRef<number | undefined>(undefined)

  const grooves: Groove[] = useMemo(
    () => [
      {
        id: 'pocket-funk',
        name: 'Pocket Funk (4 bars)',
        bpm: 95,
        bars: 4,
        description: 'Ghosted 16ths with a backbeat pop on beat 2 and 4, great for locking pocket.',
        notes: [
          { startBeat: 0, durationBeats: 0.5, note: 'A2' },
          { startBeat: 0.5, durationBeats: 0.5, note: 'A2' },
          { startBeat: 1, durationBeats: 0.25, note: 'C3' },
          { startBeat: 1.5, durationBeats: 0.25, note: 'E3' },
          { startBeat: 2, durationBeats: 0.5, note: 'A2' },
          { startBeat: 2.5, durationBeats: 0.5, note: 'G2' },
          { startBeat: 3, durationBeats: 0.25, note: 'E2' },
          { startBeat: 3.25, durationBeats: 0.75, note: 'D3' },
          // repeat motif across remaining bars
          { startBeat: 4, durationBeats: 0.5, note: 'A2' },
          { startBeat: 4.5, durationBeats: 0.5, note: 'A2' },
          { startBeat: 5, durationBeats: 0.25, note: 'C3' },
          { startBeat: 5.5, durationBeats: 0.25, note: 'E3' },
          { startBeat: 6, durationBeats: 0.5, note: 'A2' },
          { startBeat: 6.5, durationBeats: 0.5, note: 'G2' },
          { startBeat: 7, durationBeats: 0.25, note: 'E2' },
          { startBeat: 7.25, durationBeats: 0.75, note: 'D3' },
        ],
      },
      {
        id: 'motown-walk',
        name: 'Motown Walk (8 bars)',
        bpm: 88,
        bars: 8,
        description: 'Laid-back half-notes and eighth pickups to practice sitting behind the beat.',
        notes: [
          { startBeat: 0, durationBeats: 2, note: 'D2' },
          { startBeat: 2, durationBeats: 0.5, note: 'F2' },
          { startBeat: 2.5, durationBeats: 1.5, note: 'G2' },
          { startBeat: 4, durationBeats: 2, note: 'C2' },
          { startBeat: 6, durationBeats: 0.5, note: 'E2' },
          { startBeat: 6.5, durationBeats: 1.5, note: 'F2' },
          { startBeat: 8, durationBeats: 2, note: 'Bb1' },
          { startBeat: 10, durationBeats: 0.5, note: 'C2' },
          { startBeat: 10.5, durationBeats: 1.5, note: 'D2' },
          { startBeat: 12, durationBeats: 2, note: 'G1' },
          { startBeat: 14, durationBeats: 0.5, note: 'A1' },
          { startBeat: 14.5, durationBeats: 1.5, note: 'Bb1' },
        ],
      },
      {
        id: 'syncopated-hop',
        name: 'Syncopated Hop (4 bars)',
        bpm: 105,
        bars: 4,
        description: 'Sixteenth-note syncopations with a sustained pickup over the bar line.',
        notes: [
          { startBeat: 0, durationBeats: 0.75, note: 'E2' },
          { startBeat: 0.75, durationBeats: 0.25, note: 'G2' },
          { startBeat: 1.5, durationBeats: 0.5, note: 'B2' },
          { startBeat: 2.5, durationBeats: 0.75, note: 'A2' },
          { startBeat: 3.25, durationBeats: 0.75, note: 'E3' },
          { startBeat: 4, durationBeats: 0.75, note: 'E2' },
          { startBeat: 4.75, durationBeats: 0.25, note: 'G2' },
          { startBeat: 5.5, durationBeats: 0.5, note: 'B2' },
          { startBeat: 6.5, durationBeats: 0.75, note: 'D3' },
          { startBeat: 7.25, durationBeats: 0.75, note: 'B2' },
        ],
      },
    ],
    []
  )

  const selectedGroove = useMemo(
    () => grooves.find((g) => g.id === selectedGrooveId) ?? grooves[0],
    [grooves, selectedGrooveId]
  )

  const beatInterval = useMemo(() => 60 / bpm, [bpm])

  const noteFrequency = useCallback((note: string) => {
    const base = {
      C1: 32.7,
      'C#1': 34.65,
      D1: 36.71,
      Eb1: 38.89,
      E1: 41.2,
      F1: 43.65,
      'F#1': 46.25,
      G1: 49,
      Ab1: 51.91,
      A1: 55,
      Bb1: 58.27,
      B1: 61.74,
      C2: 65.41,
      'C#2': 69.3,
      D2: 73.42,
      Eb2: 77.78,
      E2: 82.41,
      F2: 87.31,
      'F#2': 92.5,
      G2: 98,
      Ab2: 103.83,
      A2: 110,
      Bb2: 116.54,
      B2: 123.47,
      C3: 130.81,
      'C#3': 138.59,
      D3: 146.83,
      Eb3: 155.56,
      E3: 164.81,
      F3: 174.61,
      'F#3': 185,
      G3: 196,
      Ab3: 207.65,
      A3: 220,
      Bb3: 233.08,
      B3: 246.94,
    } as Record<string, number>
    return base[note] ?? 110
  }, [])

  const createAudioContext = useCallback(() => {
    if (!audioContextRef.current) {
      audioContextRef.current = new AudioContext()
    }
    return audioContextRef.current
  }, [])

  const requestMicrophone = useCallback(async () => {
    const context = createAudioContext()
    await context.resume()
    if (mediaStreamSourceRef.current) return

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    const source = context.createMediaStreamSource(stream)
    const analyser = context.createAnalyser()
    analyser.fftSize = 2048
    analyser.smoothingTimeConstant = 0.6
    source.connect(analyser)

    const monitorGain = context.createGain()
    monitorGain.gain.value = 0.8
    source.connect(monitorGain)
    monitorGain.connect(context.destination)

    analyserRef.current = analyser
    mediaStreamSourceRef.current = source
    monitorGainRef.current = monitorGain
    setMicReady(true)
  }, [createAudioContext])

  const playClick = useCallback(
    (time: number, isAccent: boolean) => {
      const context = audioContextRef.current
      if (!context) return
      const osc = context.createOscillator()
      const gain = context.createGain()
      osc.frequency.value = isAccent ? 1600 : 1050
      gain.gain.setValueAtTime(0, time)
      gain.gain.linearRampToValueAtTime(isAccent ? 0.5 : 0.35, time + 0.005)
      gain.gain.exponentialRampToValueAtTime(0.001, time + 0.09)
      osc.connect(gain)
      gain.connect(context.destination)
      osc.start(time)
      osc.stop(time + 0.1)
    },
    []
  )

  const playGrooveNote = useCallback(
    (time: number, durationSeconds: number, frequency: number) => {
      const context = audioContextRef.current
      if (!context) return
      const osc = context.createOscillator()
      const gain = context.createGain()
      osc.type = 'triangle'
      osc.frequency.value = frequency
      gain.gain.setValueAtTime(0, time)
      gain.gain.linearRampToValueAtTime(0.35, time + 0.012)
      gain.gain.linearRampToValueAtTime(0.22, time + durationSeconds * 0.4)
      gain.gain.exponentialRampToValueAtTime(0.001, time + durationSeconds)
      osc.connect(gain)
      gain.connect(context.destination)
      osc.start(time)
      osc.stop(time + durationSeconds + 0.05)
    },
    []
  )

  const scheduleBeats = useCallback(() => {
    const context = audioContextRef.current
    if (!context) return
    const shouldClick = playbackSource === 'click' || isCalibrating
    while (nextNoteTimeRef.current < context.currentTime + METRONOME_LOOKAHEAD) {
      const scheduledTime = nextNoteTimeRef.current
      const isAccent = beatCounterRef.current % 4 === 0
      if (shouldClick) {
        playClick(scheduledTime, isAccent)
      }
      scheduledBeatsRef.current = [...scheduledBeatsRef.current.slice(-32), scheduledTime]
      beatCounterRef.current += 1
      nextNoteTimeRef.current += beatInterval
    }
  }, [beatInterval, isCalibrating, playbackSource, playClick])

  const grooveLengthBeats = useMemo(() => {
    if (!selectedGroove) return 0
    const lastNoteEnd = selectedGroove.notes.reduce(
      (max, note) => Math.max(max, note.startBeat + note.durationBeats),
      0
    )
    return Math.max(selectedGroove.bars * 4, lastNoteEnd)
  }, [selectedGroove])

  const beatsPerBar = useMemo(() => {
    if (!selectedGroove) return 4
    const value = grooveLengthBeats / selectedGroove.bars
    return Number.isFinite(value) && value > 0 ? value : 4
  }, [grooveLengthBeats, selectedGroove])

  const scheduleGroove = useCallback(() => {
    const context = audioContextRef.current
    if (!context || !selectedGroove || grooveLengthBeats === 0) return
    const loopDuration = grooveLengthBeats * beatInterval
    while (nextGrooveTimeRef.current < context.currentTime + METRONOME_LOOKAHEAD) {
      selectedGroove.notes.forEach((note) => {
        const startTime = nextGrooveTimeRef.current + note.startBeat * beatInterval
        const durationSeconds = Math.max(note.durationBeats * beatInterval, 0.1)
        playGrooveNote(startTime, durationSeconds, noteFrequency(note.note))
      })
      nextGrooveTimeRef.current += loopDuration
    }
  }, [beatInterval, grooveLengthBeats, noteFrequency, playGrooveNote, selectedGroove])

  const startClock = useCallback(async () => {
    await requestMicrophone()
    const context = createAudioContext()
    await context.resume()
    beatCounterRef.current = 0
    scheduledBeatsRef.current = []
    nextNoteTimeRef.current = context.currentTime + 0.1
    scheduleBeats()
    if (schedulerIdRef.current) {
      window.clearInterval(schedulerIdRef.current)
    }
    schedulerIdRef.current = window.setInterval(scheduleBeats, METRONOME_TICK_INTERVAL)
    setIsRunning(true)
  }, [createAudioContext, requestMicrophone, scheduleBeats])

  const stopGrooveLoop = useCallback(() => {
    if (grooveSchedulerRef.current) {
      window.clearInterval(grooveSchedulerRef.current)
      grooveSchedulerRef.current = undefined
    }
    if (grooveVisualFrameRef.current) {
      cancelAnimationFrame(grooveVisualFrameRef.current)
      grooveVisualFrameRef.current = undefined
    }
    setGrooveProgress(0)
    setGrooveCountdown(0)
    setIsGrooveLooping(false)
  }, [])

  const startMetronome = useCallback(async () => {
    stopGrooveLoop()
    setPlaybackSource('click')
    await startClock()
  }, [startClock, stopGrooveLoop])

  const startGrooveLoop = useCallback(async () => {
    if (!selectedGroove) return
    if (isGrooveLooping) stopGrooveLoop()
    setPlaybackSource('groove')
    await startClock()
    const context = audioContextRef.current
    if (!context) return
    const startTime = context.currentTime + 0.1
    nextGrooveTimeRef.current = startTime
    grooveLoopStartRef.current = startTime
    scheduleGroove()
    grooveSchedulerRef.current = window.setInterval(scheduleGroove, METRONOME_TICK_INTERVAL)
    setIsGrooveLooping(true)
  }, [audioContextRef, isGrooveLooping, scheduleGroove, selectedGroove, startClock, stopGrooveLoop])

  const handleStart = useCallback(async () => {
    if (playbackSource === 'groove') {
      await startGrooveLoop()
    } else {
      await startMetronome()
    }
  }, [playbackSource, startGrooveLoop, startMetronome])

  const stopMetronome = useCallback(() => {
    stopGrooveLoop()
    if (schedulerIdRef.current) {
      window.clearInterval(schedulerIdRef.current)
      schedulerIdRef.current = undefined
    }
    scheduledBeatsRef.current = []
    beatCounterRef.current = 0
    nextNoteTimeRef.current = audioContextRef.current?.currentTime ?? 0
    setIsRunning(false)
    setIsCalibrating(false)
    setCalibrationCount(0)
    setCalibrationSum(0)
    setPendingCalibrationStart(false)
  }, [stopGrooveLoop])

  const resetSession = useCallback(() => {
    setNoteResults([])
    setLastOffset(null)
    beatCounterRef.current = 0
    scheduledBeatsRef.current = []
    lastPeakRef.current = 0
  }, [])

  const startCalibration = useCallback(() => {
    stopMetronome()
    resetSession()
    setPlaybackSource('click')
    setCalibrationOffset(0)
    setIsCalibrating(true)
    setCalibrationCount(0)
    setCalibrationSum(0)
    setBpm(CALIBRATION_BPM)
    setPendingCalibrationStart(true)
  }, [resetSession, stopMetronome])

  const handleCalibrationComplete = useCallback(
    (averageOffset: number) => {
      setCalibrationOffset(averageOffset)
      setIsCalibrating(false)
      setCalibrationCount(0)
      setCalibrationSum(0)
      setNoteResults([])
      setLastOffset(null)
    },
    []
  )

  const classifyHit = useCallback(
    (offsetMs: number): HitClassification => {
      const target = practiceModes[practiceMode].targetOffset
      const delta = offsetMs - target
      if (delta < -TOLERANCE_MS) return 'early'
      if (delta > TOLERANCE_MS) return 'late'
      return 'on-time'
    },
    [practiceMode]
  )

  const recordOnset = useCallback(
    (audioTime: number) => {
      const beats = scheduledBeatsRef.current
      if (!beats.length) return
      const nearest = beats.reduce((closest, beat) =>
        Math.abs(beat - audioTime) < Math.abs(closest - audioTime) ? beat : closest
      )
      const rawOffsetMs = (audioTime - nearest) * 1000

      if (isCalibrating) {
        const nextCount = calibrationCount + 1
        const nextSum = calibrationSum + rawOffsetMs
        setCalibrationCount(nextCount)
        setCalibrationSum(nextSum)
        if (nextCount >= CALIBRATION_BEATS) {
          handleCalibrationComplete(nextSum / nextCount)
        }
      }

      const adjustedOffset = rawOffsetMs - calibrationOffset
      const classification = classifyHit(adjustedOffset)
      setNoteResults((prev) => [...prev.slice(-49), { offsetMs: adjustedOffset, classification }])
      setLastOffset(adjustedOffset)
    },
    [calibrationCount, calibrationOffset, calibrationSum, classifyHit, handleCalibrationComplete, isCalibrating]
  )

  useEffect(() => {
    if (pendingCalibrationStart && bpm === CALIBRATION_BPM) {
      startMetronome()
      setPendingCalibrationStart(false)
    }
  }, [bpm, pendingCalibrationStart, startMetronome])

  useEffect(() => {
    if (!micReady) return
    const analyser = analyserRef.current
    const context = audioContextRef.current
    if (!analyser || !context) return

    const buffer = new Float32Array(analyser.fftSize)
    const sampleTime = 1 / context.sampleRate
    const bufferDuration = buffer.length * sampleTime

    const meterLoop = () => {
      analyser.getFloatTimeDomainData(buffer)
      let sumSquares = 0
      let onsetTime: number | null = null
      const now = context.currentTime
      const rearmed =
        lastPeakRef.current === 0 || envelopeRef.current < lastPeakRef.current * ONSET_REARM_FRACTION
      for (let i = 0; i < buffer.length; i += 1) {
        sumSquares += buffer[i] * buffer[i]
        const absSample = Math.abs(buffer[i])
        const isAboveNoise = absSample > ONSET_NOISE_FLOOR
        const isAboveThreshold = absSample > ONSET_THRESHOLD
        const risingEdge = isAboveNoise && isAboveThreshold && !lastSampleAboveRef.current
        lastSampleAboveRef.current = isAboveThreshold

        if (
          risingEdge &&
          rearmed &&
          now - bufferDuration + i * sampleTime - lastOnsetTimeRef.current > ONSET_MIN_GAP
        ) {
          onsetTime = now - bufferDuration + i * sampleTime
          break
        }
      }
      const rms = Math.sqrt(sumSquares / buffer.length)
      setInputLevel(rms)

      const envelope = (envelopeRef.current = envelopeRef.current * 0.92 + rms * 0.08)
      const delta = rms - envelope
      if (onsetTime && delta > 0) {
        lastPeakRef.current = Math.max(envelope, rms)
        lastOnsetTimeRef.current = onsetTime
        recordOnset(onsetTime)
      }

      meterFrameRef.current = requestAnimationFrame(meterLoop)
    }

    meterFrameRef.current = requestAnimationFrame(meterLoop)
    return () => {
      if (meterFrameRef.current) cancelAnimationFrame(meterFrameRef.current)
    }
  }, [micReady, recordOnset])

  useEffect(() => {
    if (!isRunning) return
    schedulerIdRef.current = window.setInterval(scheduleBeats, METRONOME_TICK_INTERVAL)
    return () => {
      if (schedulerIdRef.current) window.clearInterval(schedulerIdRef.current)
    }
  }, [isRunning, scheduleBeats])

  useEffect(() => {
    if (!isGrooveLooping || grooveLengthBeats === 0) return
    const context = audioContextRef.current
    if (!context) return
    const loopDuration = grooveLengthBeats * beatInterval

    const tick = () => {
      const now = context.currentTime
      const elapsed = Math.max(0, now - grooveLoopStartRef.current)
      const wrapped = ((elapsed % loopDuration) + loopDuration) % loopDuration
      setGrooveProgress(wrapped / loopDuration)
      setGrooveCountdown(loopDuration - wrapped)
      grooveVisualFrameRef.current = requestAnimationFrame(tick)
    }

    grooveVisualFrameRef.current = requestAnimationFrame(tick)
    return () => {
      if (grooveVisualFrameRef.current) cancelAnimationFrame(grooveVisualFrameRef.current)
    }
  }, [beatInterval, grooveLengthBeats, isGrooveLooping])

  useEffect(() => {
    return () => {
      if (grooveSchedulerRef.current) window.clearInterval(grooveSchedulerRef.current)
    }
  }, [])

  const stats = useMemo(() => {
    if (!noteResults.length) return null
    const offsets = noteResults.map((n) => n.offsetMs)
    const average = offsets.reduce((sum, v) => sum + v, 0) / offsets.length
    const variance =
      offsets.reduce((sum, v) => sum + (v - average) * (v - average), 0) / offsets.length
    const stdDev = Math.sqrt(variance)
    const counts = noteResults.reduce(
      (acc, note) => {
        acc[note.classification] += 1
        return acc
      },
      { early: 0, 'on-time': 0, late: 0 } as Record<HitClassification, number>
    )
    return { average, stdDev, counts, total: noteResults.length }
  }, [noteResults])

  const targetZone = useMemo(() => {
    const target = practiceModes[practiceMode].targetOffset
    return { min: target - TOLERANCE_MS, max: target + TOLERANCE_MS }
  }, [practiceMode])

  const isTransportActive = isRunning || isGrooveLooping

  return (
    <div className="page">
      <header className="header">
        <div>
          <p className="eyebrow">Web Audio timing coach</p>
          <h1>Bass Timing Trainer</h1>
          <p className="lede">
            Connect your bass or mic, start the metronome, and watch how each note lands against the
            click.
          </p>
        </div>
        <div className="mode-card">
          <p className="label">Practice mode</p>
          <select value={practiceMode} onChange={(e) => setPracticeMode(e.target.value as PracticeModeKey)}>
            {Object.entries(practiceModes).map(([key, mode]) => (
              <option key={key} value={key}>
                {mode.label}
              </option>
            ))}
          </select>
          <p className="description">{practiceModes[practiceMode].description}</p>
          <p className="description">
            Target window: {Math.round(targetZone.min)} ms to {Math.round(targetZone.max)} ms
          </p>
        </div>
      </header>

      <main className="grid">
        <section className="panel controls">
          <h2>Transport</h2>
          <label className="control">
            <span>BPM</span>
            <div className="bpm-control">
              <input
                type="range"
                min={40}
                max={220}
                value={bpm}
                onChange={(e) => setBpm(Number(e.target.value))}
              />
              <input
                className="bpm-input"
                type="number"
                min={40}
                max={220}
                value={bpm}
                onChange={(e) => setBpm(Number(e.target.value))}
              />
            </div>
          </label>
          <div className="playback-card">
            <div className="playback-header">
              <p className="label">What to hear</p>
              <p className="description">Pick between a simple click or the selected groove.</p>
            </div>
            <div className="pill-row">
              <button
                className={`pill ${playbackSource === 'click' ? 'active' : ''}`}
                onClick={() => {
                  setPlaybackSource('click')
                  stopGrooveLoop()
                }}
              >
                Metronome click
              </button>
              <button
                className={`pill ${playbackSource === 'groove' ? 'active' : ''}`}
                onClick={() => setPlaybackSource('groove')}
              >
                Groove loop
              </button>
            </div>
            <p className="hint compact">
              {playbackSource === 'groove'
                ? 'Groove playback keeps the beat grid muted so you can sit inside the line.'
                : 'Use the accented click when you want a clean reference without extra notes.'}
            </p>
          </div>
          <div className="button-row">
            <button onClick={handleStart}>
              {playbackSource === 'groove' ? 'Start groove' : 'Start click'}
            </button>
            <button className="ghost stop" onClick={stopMetronome} disabled={!isTransportActive}>
              Stop all sound
            </button>
            <button className="ghost" onClick={resetSession}>
              Reset session
            </button>
          </div>

          <div className="calibration-card">
            <div className="calibration-header">
              <div>
                <p className="label">Calibration</p>
                <p className="description">
                  Play {CALIBRATION_BEATS} notes at {CALIBRATION_BPM} BPM to measure and remove system latency.
                </p>
                <p className="value small">Applied offset: {Math.round(calibrationOffset)} ms</p>
              </div>
              <button onClick={startCalibration} disabled={isCalibrating}>
                {isCalibrating ? 'Calibrating…' : 'Start calibration'}
              </button>
            </div>
            {isCalibrating && (
              <p className="hint">
                Captured {calibrationCount}/{CALIBRATION_BEATS} beats… keep playing steady quarter notes.
              </p>
            )}
          </div>

          <div className="groove-card">
            <div className="groove-header">
              <div>
                <p className="label">Groove library</p>
                <p className="description">Loop a short bass line with mixed note lengths.</p>
              </div>
              <button className="ghost" onClick={() => setBpm(selectedGroove.bpm)}>
                Set BPM to {selectedGroove.bpm}
              </button>
            </div>
            <select value={selectedGrooveId} onChange={(e) => setSelectedGrooveId(e.target.value)}>
              {grooves.map((groove) => (
                <option key={groove.id} value={groove.id}>
                  {groove.name}
                </option>
              ))}
            </select>
            <p className="description">{selectedGroove.description}</p>
            <div className="groove-meta" role="list">
              <span role="listitem">{selectedGroove.bars} bars</span>
              <span role="listitem">Suggested {selectedGroove.bpm} BPM</span>
              <span role="listitem">Repeats automatically</span>
            </div>
            {grooveLengthBeats > 0 && (
              <div className="groove-visual" aria-label="groove timeline">
                <div className="groove-track">
                  <motion.div
                    className="groove-progress"
                    aria-hidden
                    animate={{ width: `${grooveProgress * 100}%` }}
                    transition={{ ease: 'linear', duration: 0.08 }}
                  />
                  <div className="groove-note-layer" aria-hidden>
                    <AnimatePresence>
                      {selectedGroove.notes.map((note, idx) => {
                        const startPercent = (note.startBeat / grooveLengthBeats) * 100
                        const widthPercent = (Math.max(note.durationBeats, 0.25) / grooveLengthBeats) * 100
                        return (
                          <motion.div
                            key={`${note.note}-${idx}`}
                            className="groove-block"
                            style={{ left: `${startPercent}%`, width: `${widthPercent}%` }}
                            title={`${note.note} for ${note.durationBeats.toFixed(2)} beats`}
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: -10 }}
                            transition={{ duration: 0.12, delay: idx * 0.01 }}
                          >
                            <span>{note.note}</span>
                            <small>{note.durationBeats.toFixed(2)}b</small>
                          </motion.div>
                        )
                      })}
                    </AnimatePresence>
                  </div>
                  <div className="groove-ticks" aria-hidden>
                    {Array.from({ length: grooveLengthBeats + 1 }, (_, idx) => {
                      const isBar = idx % beatsPerBar === 0
                      const barNumber = idx / beatsPerBar + 1
                      const label = idx === grooveLengthBeats
                        ? 'Loop'
                        : isBar && Number.isInteger(barNumber)
                        ? `Bar ${barNumber}`
                        : ''
                      return (
                        <span
                          key={idx}
                          className={isBar ? 'bar' : ''}
                          style={{ left: `${(idx / grooveLengthBeats) * 100}%` }}
                        >
                          {label}
                        </span>
                      )
                    })}
                  </div>
                </div>
                <div className="groove-countdown-row">
                  <span>Loop length: {grooveLengthBeats} beats</span>
                  <span>Next downbeat in {grooveCountdown.toFixed(1)}s</span>
                </div>
              </div>
            )}
            <div className="button-row">
              {isGrooveLooping ? (
                <button className="ghost" onClick={stopGrooveLoop}>
                  Stop groove loop
                </button>
              ) : (
                <button onClick={startGrooveLoop}>Start groove loop</button>
              )}
            </div>
            <div className="groove-pattern" aria-label="groove pattern">
              {selectedGroove.notes.map((note, idx) => (
                <div key={`${note.note}-${idx}`} className="groove-note">
                  <span className="beat">Beat {note.startBeat.toFixed(2)}</span>
                  <span className="note">{note.note}</span>
                  <span className="duration">{note.durationBeats.toFixed(2)} beats</span>
                </div>
              ))}
            </div>
          </div>

          <div className="meter">
            <div className="meter-label">
              Input level {micReady ? '' : '(waiting for mic permission...)'}
            </div>
            <div className="meter-bar">
              <div className="meter-fill" style={{ width: `${Math.min(1, inputLevel * 10) * 100}%` }} />
            </div>
          </div>
          <p className="hint">
            Tip: keep the fader in the green. Adjust your interface gain so the bar moves but does not
            slam against the right edge.
          </p>
        </section>

        <section className="panel visualization">
          <h2>Timing feedback</h2>
          <div className="viz-legend">
            <span className="dot early" /> Early
            <span className="dot on" /> On time
            <span className="dot late" /> Late
          </div>
          <div className="viz" aria-label="recent note offsets">
            {noteResults.length === 0 && <p className="muted">Play a note to see feedback.</p>}
            {noteResults.map((result, index) => {
              const clamped = Math.max(-80, Math.min(80, result.offsetMs))
              const left = 50 + (clamped / 160) * 100
              return (
                <div
                  key={`${result.offsetMs}-${index}`}
                  className={`viz-dot ${result.classification.replace('on-time', 'on')}`}
                  style={{ left: `${left}%` }}
                  title={`${Math.round(result.offsetMs)} ms ${result.classification}`}
                />
              )
            })}
            <div className="viz-axis">
              <span>-80ms</span>
              <span>On</span>
              <span>+80ms</span>
            </div>
          </div>
          <div className="current-offset">
            <p className="label">Last note</p>
            <p className="value">{lastOffset === null ? '—' : `${Math.round(lastOffset)} ms`}</p>
            <p className="description">
              Target: {practiceModes[practiceMode].targetOffset} ms (±{TOLERANCE_MS} ms tolerance)
            </p>
          </div>
        </section>

        <section className="panel stats">
          <h2>Session stats</h2>
          {stats ? (
            <div className="stats-grid">
              <div>
                <p className="label">Notes analyzed</p>
                <p className="value">{stats.total}</p>
              </div>
              <div>
                <p className="label">Average offset</p>
                <p className="value">{stats.average.toFixed(1)} ms</p>
              </div>
              <div>
                <p className="label">Tightness (stdev)</p>
                <p className="value">{stats.stdDev.toFixed(1)} ms</p>
              </div>
              <div>
                <p className="label">Spread</p>
                <p className="value">
                  Early {stats.counts.early} • On {stats.counts['on-time']} • Late {stats.counts.late}
                </p>
              </div>
            </div>
          ) : (
            <p className="muted">Play for a few bars to generate stats.</p>
          )}
          <p className="hint">
            Stats reset whenever you hit “Reset session”. Try different modes to feel how your time
            shifts.
          </p>
        </section>
      </main>

      <section className="panel notes">
        <h2>How it works</h2>
        <ul>
          <li>Metronome scheduling uses a short-lookahead timer so clicks stay steady even when the UI updates.</li>
          <li>Input audio is monitored with an analyser node; onsets trigger when energy jumps above a smoothed envelope.</li>
          <li>Each onset is compared against the nearest scheduled beat to compute the offset in milliseconds.</li>
          <li>Calibration captures 60 notes at 90 BPM, averages the offset, then applies that value so “0 ms” reflects your rig’s latency.</li>
          <li>Practice modes shift the target zone so you can intentionally sit ahead or behind the click.</li>
        </ul>
        <p className="muted">
          Suggested tweaks: adjust <code>ONSET_THRESHOLD</code> for more/less sensitivity, or change <code>TOLERANCE_MS</code> to
          widen the target zone. On slow tempos, try a lower threshold; on louder rigs, raise the noise floor.
        </p>
      </section>
    </div>
  )
}

export default App
