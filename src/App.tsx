import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './App.css'

type PracticeModeKey = 'on' | 'behind' | 'ahead'

type HitClassification = 'early' | 'on-time' | 'late'

type NoteResult = {
  offsetMs: number
  classification: HitClassification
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
const TOLERANCE_MS = 15
const CALIBRATION_BEATS = 60
const CALIBRATION_BPM = 90

function App() {
  const [bpm, setBpm] = useState(90)
  const [isRunning, setIsRunning] = useState(false)
  const [practiceMode, setPracticeMode] = useState<PracticeModeKey>('on')
  const [inputLevel, setInputLevel] = useState(0)
  const [noteResults, setNoteResults] = useState<NoteResult[]>([])
  const [lastOffset, setLastOffset] = useState<number | null>(null)
  const [micReady, setMicReady] = useState(false)
  const [calibrationOffset, setCalibrationOffset] = useState(0)
  const [isCalibrating, setIsCalibrating] = useState(false)
  const [calibrationCount, setCalibrationCount] = useState(0)
  const [calibrationSum, setCalibrationSum] = useState(0)
  const [pendingCalibrationStart, setPendingCalibrationStart] = useState(false)

  const audioContextRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const mediaStreamSourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const monitorGainRef = useRef<GainNode | null>(null)
  const schedulerIdRef = useRef<number | undefined>(undefined)
  const nextNoteTimeRef = useRef(0)
  const beatCounterRef = useRef(0)
  const scheduledBeatsRef = useRef<number[]>([])
  const envelopeRef = useRef(0)
  const lastOnsetTimeRef = useRef(0)
  const lastSampleAboveRef = useRef(false)
  const meterFrameRef = useRef<number | undefined>(undefined)

  const beatInterval = useMemo(() => 60 / bpm, [bpm])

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

  const scheduleBeats = useCallback(() => {
    const context = audioContextRef.current
    if (!context) return
    while (nextNoteTimeRef.current < context.currentTime + METRONOME_LOOKAHEAD) {
      const scheduledTime = nextNoteTimeRef.current
      const isAccent = beatCounterRef.current % 4 === 0
      playClick(scheduledTime, isAccent)
      scheduledBeatsRef.current = [...scheduledBeatsRef.current.slice(-32), scheduledTime]
      beatCounterRef.current += 1
      nextNoteTimeRef.current += beatInterval
    }
  }, [beatInterval, playClick])

  const startMetronome = useCallback(async () => {
    await requestMicrophone()
    const context = createAudioContext()
    await context.resume()
    beatCounterRef.current = 0
    nextNoteTimeRef.current = context.currentTime + 0.1
    scheduleBeats()
    schedulerIdRef.current = window.setInterval(scheduleBeats, METRONOME_TICK_INTERVAL)
    setIsRunning(true)
  }, [createAudioContext, requestMicrophone, scheduleBeats])

  const stopMetronome = useCallback(() => {
    if (schedulerIdRef.current) {
      window.clearInterval(schedulerIdRef.current)
    }
    setIsRunning(false)
    setIsCalibrating(false)
    setCalibrationCount(0)
    setCalibrationSum(0)
  }, [])

  const resetSession = useCallback(() => {
    setNoteResults([])
    setLastOffset(null)
    beatCounterRef.current = 0
    scheduledBeatsRef.current = []
  }, [])

  const startCalibration = useCallback(() => {
    stopMetronome()
    resetSession()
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
      for (let i = 0; i < buffer.length; i += 1) {
        sumSquares += buffer[i] * buffer[i]
        const absSample = Math.abs(buffer[i])
        const isAboveNoise = absSample > ONSET_NOISE_FLOOR
        const risingEdge = isAboveNoise && absSample > ONSET_THRESHOLD && !lastSampleAboveRef.current
        lastSampleAboveRef.current = isAboveNoise

        if (
          risingEdge &&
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
          <h2>Metronome</h2>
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
          <div className="button-row">
            {isRunning ? (
              <button className="ghost" onClick={stopMetronome}>
                Stop
              </button>
            ) : (
              <button onClick={startMetronome}>Start</button>
            )}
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
