import { useMemo, useState } from 'react'

import { Sheet, SheetButton } from './Sheet.tsx'
import { safeColour } from '../lib/colours.ts'
import { formatDayHeading } from '../lib/days.ts'
import { formatClock, formatDuration } from '../lib/time.ts'
import type { Event, FieldDef, Tracker } from '../types.ts'

/* -------------------------------------------------- local ⇄ epoch bridge -- */

/**
 * The one place in the app where a *typed* time becomes a stored one.
 *
 * Everything in the database is UTC epoch milliseconds; everything a person
 * enters is their own wall clock. The bridge is deliberately the `Date`
 * constructor in both directions — `new Date(y, m, d, h, min)` means "this
 * wall-clock instant in the device's current zone" by definition, and the
 * `getFullYear`/`getHours` family means the same thing coming back. There is no
 * offset arithmetic here and there must never be: a hand-rolled `+ tzOffset`
 * is wrong twice a year, and one of those days is an overnight.
 *
 * This is not day arithmetic — every day boundary in TickIt lives in
 * `lib/days.ts` and nowhere else. This is parsing and formatting only.
 */
export interface LocalParts {
  /** `YYYY-MM-DD`, as `<input type="date">` speaks it. */
  date: string
  /** `HH:mm`, as `<input type="time">` speaks it. */
  time: string
}

const EMPTY_PARTS: LocalParts = { date: '', time: '' }

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0')
}

export function toLocalParts(ms: number | null): LocalParts {
  if (ms === null) return EMPTY_PARTS
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return EMPTY_PARTS
  return {
    date: `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  }
}

export function partsAreEmpty(parts: LocalParts): boolean {
  return parts.date === '' && parts.time === ''
}

/** `null` when the pair is incomplete or does not describe a real instant. */
export function fromLocalParts(parts: LocalParts): number | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(parts.date)
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(parts.time)
  if (!dateMatch || !timeMatch) return null

  const [year, month, day] = dateMatch.slice(1).map(Number) as [number, number, number]
  const [hour, minute] = timeMatch.slice(1).map(Number) as [number, number]
  if (hour > 23 || minute > 59) return null

  const d = new Date(year, month - 1, day, hour, minute, 0, 0)
  // The constructor happily rolls 31 February over into March. Round-tripping
  // the fields is how a rolled-over date is caught.
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null
  return d.getTime()
}

/**
 * The edited value for a timestamp, preserving the original to the millisecond
 * when nothing about the wall clock actually changed. Minutes are all a native
 * time input carries, so re-saving an untouched event would otherwise quietly
 * shave the seconds off every timestamp it ever touched.
 */
function resolve(parts: LocalParts, original: number | null): number | null {
  if (partsAreEmpty(parts)) return null
  const baseline = toLocalParts(original)
  if (original !== null && parts.date === baseline.date && parts.time === baseline.time) {
    return original
  }
  return fromLocalParts(parts)
}

/* ------------------------------------------------------------- the sheet -- */

export interface EventPatch {
  startAt?: number
  endAt?: number | null
  values?: Record<string, string | number | boolean>
  note?: string | null
  /**
   * A counted span's taps, corrected. Sent as the whole array — and only ever
   * *shorter* than what is stored, because a tick that was never taken has no
   * timestamp to invent. See `CountField`.
   */
  ticks?: number[]
}

interface EventSheetProps {
  event: Event
  /** Undefined when the tracker has since been deleted — the event outlives it
   *  on screen for exactly as long as it takes to read or remove it. */
  tracker: Tracker | undefined
  onSave: (patch: EventPatch) => void
  onDelete: () => void
  onClose: () => void
  saving: boolean
  /** An API error code, shown verbatim-ish rather than swallowed. */
  error: string | null
}

export function EventSheet({
  event,
  tracker,
  onSave,
  onDelete,
  onClose,
  saving,
  error,
}: EventSheetProps) {
  const name = tracker?.name ?? 'Deleted tracker'
  const colour = safeColour(tracker?.colour)
  const isSpan = event.type === 'INTERVAL'
  const running = isSpan && event.endAt === null
  const field: FieldDef | undefined = tracker?.fields?.[0]

  const [start, setStart] = useState<LocalParts>(() => toLocalParts(event.startAt))
  const [end, setEnd] = useState<LocalParts>(() => toLocalParts(event.endAt))
  const [note, setNote] = useState(event.note ?? '')
  // Seeded from the stored values so a value whose field has since been deleted
  // is echoed back untouched — the server accepts an unchanged orphan and
  // rejects a changed one, so rewriting history here would make the event
  // permanently uneditable (CONTRACT.md).
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() => ({
    ...event.values,
  }))
  const [confirming, setConfirming] = useState(false)
  // How many of the stored taps survive the edit. Only ever reduced.
  const [kept, setKept] = useState(() => event.ticks?.length ?? 0)
  /**
   * What an untouched End field means, to the millisecond.
   *
   * Normally the stored `endAt`, which is what makes re-saving an untouched
   * event preserve its seconds (see `resolve`). Popping a tick that *was* the
   * end moves this to the new last tick — the field itself only carries
   * minutes, so without a baseline the pre-fill would round-trip to the old
   * value and the correction would never be sent.
   */
  const [endBaseline, setEndBaseline] = useState<number | null>(event.endAt)

  const nextStart = resolve(start, event.startAt)
  const nextEnd = isSpan ? resolve(end, endBaseline) : null

  const storedTicks = event.ticks
  const nextTicks = storedTicks !== null && kept < storedTicks.length
    ? storedTicks.slice(0, kept)
    : null

  /**
   * Drop the most recent tap.
   *
   * If the end time on the form is still the tick being removed, move it to the
   * new last tick rather than leaving a span ending on a count that no longer
   * exists. Done here, visibly and overridable, rather than left to the server
   * to fix quietly after saving.
   */
  const dropLastTick = () => {
    if (storedTicks === null || kept <= 1) return
    const removed = storedTicks[kept - 1]
    const newLast = storedTicks[kept - 2]
    setKept(kept - 1)
    if (removed !== undefined && newLast !== undefined && nextEnd === removed) {
      setEnd(toLocalParts(newLast))
      setEndBaseline(newLast)
    }
  }

  const problem = useMemo(() => {
    if (partsAreEmpty(start)) return 'An event needs a start time.'
    if (nextStart === null) return 'That start date is not a real day.'
    if (isSpan && !partsAreEmpty(end)) {
      if (nextEnd === null) return 'That end date is not a real day.'
      // Caught here rather than at the server: a 400 arriving after a tap is a
      // worse way to learn this than a line of text that was already on screen.
      if (nextEnd < nextStart) return 'It cannot end before it starts.'
    }
    return null
  }, [start, end, nextStart, nextEnd, isSpan])

  const patch = useMemo((): EventPatch => {
    const out: EventPatch = {}
    if (nextStart !== null && nextStart !== event.startAt) out.startAt = nextStart
    // endAt is NEVER sent for an INSTANT: the server answers 400 NOT_AN_INTERVAL
    // rather than let a Moment turn into a Span behind its tracker's back.
    if (isSpan && nextEnd !== event.endAt) out.endAt = nextEnd
    if (nextTicks !== null) out.ticks = nextTicks
    const trimmed = note.trim()
    if (trimmed !== (event.note ?? '')) out.note = trimmed === '' ? null : trimmed
    if (!sameValues(values, event.values)) out.values = values
    return out
  }, [nextStart, nextEnd, nextTicks, note, values, event, isSpan])

  const dirty = Object.keys(patch).length > 0
  const duration =
    nextStart !== null && nextEnd !== null && nextEnd >= nextStart ? nextEnd - nextStart : null

  const wasEdited = event.updatedAt !== event.createdAt
  const when = `${formatDayHeading(event.startAt).toLowerCase()} at ${formatClock(event.startAt)}`

  if (confirming) {
    // Deliberately the *stored* times, not the ones half-typed into the form
    // above: the confirm has to describe the row that is about to disappear.
    // A zero-length span is a real thing that happened at one moment, so it is
    // described as one. ", 0s long" reads as a bug about a one-tap session.
    const stored =
      isSpan && event.endAt !== null && event.endAt !== event.startAt
        ? event.endAt - event.startAt
        : null
    const counts = event.ticks?.length ?? null

    return (
      <Sheet
        open
        onClose={() => setConfirming(false)}
        eyebrow="permanent"
        title={`Delete this ${name}?`}
        body={
          <>
            The {isSpan ? 'span' : 'moment'} logged{' '}
            <strong className="font-medium text-text">
              {formatDayHeading(event.startAt).toLowerCase()} at{' '}
              <span className="digits">{formatClock(event.startAt)}</span>
            </strong>
            {counts !== null ? `, ${counts} ${counts === 1 ? 'count' : 'counts'}` : ''}
            {stored !== null ? `, ${formatDuration(stored)} long` : running ? ', still running' : ''}
            . It leaves the database outright — there is no undo and no export.
          </>
        }
      >
        <SheetButton tone="danger" onClick={onDelete}>
          Delete the {formatClock(event.startAt)} {name}
        </SheetButton>
        <SheetButton tone="quiet" onClick={() => setConfirming(false)}>
          Keep it
        </SheetButton>
      </Sheet>
    )
  }

  return (
    <Sheet
      open
      onClose={onClose}
      eyebrow={`${running ? 'running span' : isSpan ? 'span' : 'moment'} · logged ${when}${
        wasEdited ? ' · edited' : ''
      }`}
      title={name}
      body={
        tracker
          ? 'Times are your local clock.'
          : 'This tracker has been deleted. The event can still be corrected or removed.'
      }
    >
      <div className="-mt-3 flex flex-col gap-4">
        <LocalTimeField
          label="Started"
          value={start}
          onChange={setStart}
          accent={colour}
          onNow={() => setStart(toLocalParts(Date.now()))}
        />

        {isSpan ? (
          <LocalTimeField
            label="Ended"
            value={end}
            onChange={setEnd}
            accent={colour}
            hint={
              partsAreEmpty(end)
                ? 'Empty — this span is still running.'
                : duration === 0
                  ? 'No length — start and end are the same moment.'
                  : duration !== null
                    ? `Lasted ${formatDuration(duration)}.`
                    : undefined
            }
            onClear={partsAreEmpty(end) ? undefined : () => setEnd(EMPTY_PARTS)}
            onNow={() => {
              // Exact, like the quick lengths: the field only shows minutes, and
              // "stopped now" should mean now, not the top of this minute.
              const at = Date.now()
              setEnd(toLocalParts(at))
              setEndBaseline(at)
            }}
          />
        ) : null}

        {/* Most entries are written up afterwards from a note like "Right 15
            min", so the end is usually a length, not a clock time. Not on a
            counted span, whose end is its last tap. */}
        {isSpan && storedTicks === null && nextStart !== null ? (
          <QuickLengths
            current={duration}
            onPick={(ms) => {
              const at = nextStart + ms
              setEnd(toLocalParts(at))
              // Exact, not rounded to the minute the field shows: a start with
              // seconds on it would otherwise come back as "14m 30s".
              setEndBaseline(at)
            }}
          />
        ) : null}

        {storedTicks !== null ? (
          <CountField
            kept={kept}
            stored={storedTicks.length}
            accent={colour}
            onDrop={dropLastTick}
          />
        ) : null}

        {field ? (
          <ValueField
            field={field}
            value={values[field.id]}
            onChange={(next) =>
              setValues((current) => {
                const copy = { ...current }
                if (next === undefined) delete copy[field.id]
                else copy[field.id] = next
                return copy
              })
            }
          />
        ) : null}

        <div>
          <p className="stencil mb-2.5">Note</p>
          <input
            aria-label="Note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Anything worth remembering"
            enterKeyHint="done"
            maxLength={200}
            className="h-[60px] w-full rounded-2xl border border-ink-600 bg-ink-700 px-4 text-[17px] outline-none placeholder:text-text-dim/60 focus:border-periwinkle"
          />
        </div>

        {problem !== null || error !== null ? (
          <p role="alert" className="text-[15px] leading-snug text-ember">
            {problem ?? messageFor(error ?? '')}
          </p>
        ) : null}
      </div>

      <SheetButton
        tone="primary"
        onClick={() => onSave(patch)}
        disabled={saving || !dirty || problem !== null}
      >
        {saving ? 'Saving…' : dirty ? 'Save correction' : 'Nothing changed'}
      </SheetButton>
      <SheetButton tone="quiet" onClick={() => setConfirming(true)}>
        <span className="text-ember">Delete…</span>
      </SheetButton>
    </Sheet>
  )
}

function messageFor(code: string): string {
  switch (code) {
    case 'NOT_AN_INTERVAL':
      return 'A Moment cannot be given an end time.'
    // Each tick code gets its own sentence. The server went to the trouble of
    // telling them apart; collapsing them into "something went wrong" here
    // would throw that away at exactly the moment it is useful.
    case 'NOT_COUNTED':
      return 'This span was not counted, so it has no count to correct.'
    case 'TICKS_REQUIRED':
      return 'A counted span keeps at least one count. Delete the event instead.'
    case 'TOO_MANY_TICKS':
      return 'That is more counts than one span can hold.'
    case 'TICKS_NOT_ASCENDING':
      return 'The counts are out of order.'
    case 'TICK_BEFORE_START':
      return 'A count is timed before the span begins. Move the start earlier, or drop that count.'
    case 'BAD_TICKS':
      return 'The server could not read the counts.'
    case 'UNKNOWN_FIELD':
      return 'That field no longer exists on this tracker.'
    case 'BAD_FIELD_VALUE':
      return 'That value does not fit the field.'
    case 'NETWORK':
      return 'Could not reach the server. Nothing was changed.'
    default:
      return 'The server refused the change. Nothing was saved.'
  }
}

function sameValues(
  a: Record<string, string | number | boolean>,
  b: Record<string, string | number | boolean>,
): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((k) => Object.is(a[k], b[k]))
}

/* ------------------------------------------------------------- controls -- */

/**
 * The count, correctable — downwards only.
 *
 * `ticks` is the source of truth and the count is `ticks.length`, so a count
 * can honestly be *reduced*: dropping the most recent taps discards timestamps
 * that exist. It cannot be raised, because a tap that never happened has no
 * time it could be said to have happened at, and putting a fabricated one in
 * the array would move the span's end to an instant nobody logged. Hence one
 * button, one direction, and a line saying why.
 */
function CountField({
  kept,
  stored,
  accent,
  onDrop,
}: {
  kept: number
  stored: number
  accent: string
  onDrop: () => void
}) {
  return (
    <div>
      <p className="stencil mb-2.5" style={{ color: accent }}>
        Count
      </p>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onDrop}
          disabled={kept <= 1}
          aria-label="Remove the most recent count"
          className="tap flex size-[60px] shrink-0 items-center justify-center rounded-2xl border border-ink-600 bg-ink-700 text-[26px] leading-none font-light text-text disabled:opacity-35"
        >
          <span aria-hidden>−</span>
        </button>

        <p
          className="digits flex h-[60px] min-w-0 flex-1 items-center rounded-2xl border border-ink-600 bg-ink-700 px-4 text-[20px]"
          aria-label={`${kept} ${kept === 1 ? 'count' : 'counts'}`}
        >
          <span aria-hidden>×{kept}</span>
          {kept < stored ? (
            <span aria-hidden className="ml-2 text-[13px] text-text-dim">
              was ×{stored}
            </span>
          ) : null}
        </p>
      </div>

      <p className="mt-2 text-[13px] leading-snug text-text-dim">
        {kept <= 1
          ? 'The first count is the span\u2019s own start — to remove it, delete the event.'
          : 'A count can only go down: each one is a recorded time, and there is none to invent for a tap that never happened. Removing the last one moves the end back with it.'}
      </p>
    </div>
  )
}

/**
 * A date and a clock, side by side, both native so the phone's own pickers do
 * the work. The pair is the unit — a date without a time means nothing here.
 */
function LocalTimeField({
  label,
  value,
  onChange,
  accent,
  hint,
  onClear,
  onNow,
}: {
  label: string
  value: LocalParts
  onChange: (next: LocalParts) => void
  accent: string
  hint?: string
  onClear?: () => void
  /** Fill the field with the current time. Nothing is saved until Save. */
  onNow?: () => void
}) {
  return (
    <div>
      <div className="mb-2.5 flex items-baseline justify-between gap-3">
        <p className="stencil" style={{ color: accent }}>
          {label}
        </p>
        <div className="flex items-baseline gap-4">
          {onClear ? (
            <button
              type="button"
              onClick={onClear}
              className="stencil tap text-text-dim underline-offset-4 active:text-text"
            >
              reopen span
            </button>
          ) : null}
          {onNow ? (
            <button
              type="button"
              onClick={onNow}
              aria-label={`Set ${label.toLowerCase()} to now`}
              className="stencil tap rounded-full border px-3 py-1 active:opacity-70"
              style={{ color: accent, borderColor: accent }}
            >
              now
            </button>
          ) : null}
        </div>
      </div>

      <div className="flex gap-2.5">
        <input
          type="date"
          aria-label={`${label} date`}
          value={value.date}
          onChange={(e) => onChange({ ...value, date: e.target.value })}
          className="digits h-[60px] min-w-0 flex-[1.15] rounded-2xl border border-ink-600 bg-ink-700 px-3 text-[14px] outline-none focus:border-periwinkle"
        />
        <input
          type="time"
          aria-label={`${label} time`}
          value={value.time}
          onChange={(e) => onChange({ ...value, time: e.target.value })}
          // Wide enough for a 12-hour locale's "09:30 AM" plus its picker glyph:
          // a clipped time is exactly the field you cannot afford to misread.
          className="digits h-[60px] min-w-0 flex-1 rounded-2xl border border-ink-600 bg-ink-700 px-3 text-[14px] outline-none focus:border-periwinkle"
        />
      </div>

      {hint ? <p className="mt-2 text-[13px] leading-snug text-text-dim">{hint}</p> : null}
    </div>
  )
}

/**
 * The captured value, editable. Unlike the capture sheet nothing here commits
 * on selection — this is a correction being composed, so a second tap on the
 * chosen chip clears it again and Save is what lands it.
 */
function ValueField({
  field,
  value,
  onChange,
}: {
  field: FieldDef
  value: string | number | boolean | undefined
  onChange: (next: string | number | boolean | undefined) => void
}) {
  const toggle = (next: string | number | boolean) => onChange(value === next ? undefined : next)

  return (
    <div>
      <p className="stencil mb-2.5">{field.label}</p>

      {field.kind === 'CHOICE' ? (
        <div role="radiogroup" aria-label={field.label} className="flex flex-wrap gap-2.5">
          {(field.options ?? []).map((option) => (
            <Chip
              key={option}
              label={option}
              selected={value === option}
              onSelect={() => toggle(option)}
            />
          ))}
        </div>
      ) : null}

      {field.kind === 'BOOL' ? (
        <div role="radiogroup" aria-label={field.label} className="flex gap-2.5">
          <Chip label="Yes" selected={value === true} onSelect={() => toggle(true)} />
          <Chip label="No" selected={value === false} onSelect={() => toggle(false)} />
        </div>
      ) : null}

      {field.kind === 'NUMBER' ? (
        <div className="flex items-center gap-3">
          <input
            aria-label={field.label}
            inputMode="decimal"
            value={value === undefined ? '' : String(value)}
            onChange={(e) => {
              const raw = e.target.value.trim()
              if (raw === '') return onChange(undefined)
              const parsed = Number(raw)
              onChange(Number.isFinite(parsed) ? parsed : undefined)
            }}
            className="digits h-[60px] min-w-0 flex-1 rounded-2xl border border-ink-600 bg-ink-700 px-4 text-[20px] outline-none focus:border-periwinkle"
          />
          {field.unit ? (
            <span className="shrink-0 text-[15px] text-text-dim">{field.unit}</span>
          ) : null}
        </div>
      ) : null}

      {field.kind === 'TEXT' ? (
        <input
          aria-label={field.label}
          value={value === undefined ? '' : String(value)}
          onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
          maxLength={200}
          className="h-[60px] w-full rounded-2xl border border-ink-600 bg-ink-700 px-4 text-[17px] outline-none focus:border-periwinkle"
        />
      ) : null}
    </div>
  )
}

const QUICK_LENGTHS_MIN = [5, 10, 15, 20, 30] as const

/** "+15m" — sets the end that long after the start. */
function QuickLengths({
  current,
  onPick,
}: {
  /** The length on the form now, to mark the chip that matches it. */
  current: number | null
  onPick: (ms: number) => void
}) {
  return (
    <div role="group" aria-label="Set the end from a length" className="-mt-1.5 flex gap-2">
      {QUICK_LENGTHS_MIN.map((min) => {
        const ms = min * 60_000
        const selected = current === ms
        return (
          <button
            key={min}
            type="button"
            onClick={() => onPick(ms)}
            aria-pressed={selected}
            aria-label={`Ends ${min} minutes after it started`}
            // Five across, sharing the row evenly, at any phone width.
            className={`tap digits h-11 min-w-0 flex-1 rounded-full border text-[14px] ${
              selected ? 'border-mauve bg-mauve/12 text-text' : 'border-ink-600 bg-ink-700 text-text-dim'
            }`}
          >
            +{min}m
          </button>
        )
      })}
    </div>
  )
}

function Chip({
  label,
  selected,
  onSelect,
}: {
  label: string
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={`tap h-[54px] rounded-full border px-5 text-[17px] ${
        selected ? 'border-mauve bg-mauve/12 text-text' : 'border-ink-600 bg-ink-700 text-text'
      }`}
    >
      {label}
    </button>
  )
}
