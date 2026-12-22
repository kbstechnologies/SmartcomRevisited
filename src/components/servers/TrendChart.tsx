import { useState, type PointerEvent } from 'react'

export interface Point {
  at: number
  /** Null where nothing was measured; the line breaks there. */
  value: number | null
}

const WIDTH = 320
const HEIGHT = 72

/** One measure over time. Move along it to read a moment. */
export default function TrendChart({
  title,
  points,
  format,
  max,
  from,
  to,
}: {
  title: string
  points: Point[]
  format: (value: number) => string
  /** A fixed top, such as 100 for percent. */
  max?: number
  from: number
  to: number
}) {
  const [near, setNear] = useState<Point | null>(null)
  const known = points.filter((point): point is { at: number; value: number } => point.value !== null)
  const latest = known.at(-1)
  const top = max ?? Math.max(1e-9, ...known.map((point) => point.value)) * 1.1
  const x = (at: number) => ((at - from) / Math.max(1, to - from)) * WIDTH
  const y = (value: number) => HEIGHT - 3 - (Math.min(value, top) / top) * (HEIGHT - 8)

  let path = ''
  let drawing = false
  for (const point of points) {
    if (point.value === null) drawing = false
    else {
      path += `${drawing ? 'L' : 'M'}${x(point.at).toFixed(1)} ${y(point.value).toFixed(1)} `
      drawing = true
    }
  }

  const follow = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    const at = from + ((event.clientX - box.left) / box.width) * (to - from)
    setNear(
      known.reduce<(typeof known)[number] | null>(
        (best, point) =>
          !best || Math.abs(point.at - at) < Math.abs(best.at - at) ? point : best,
        null
      )
    )
  }
  const shown = near ?? latest

  return (
    <figure className="rounded border border-gray-700 bg-gray-900/40 p-3 min-w-0">
      <figcaption className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-gray-400">{title}</span>
        <span className="text-gray-400">
          <span className="text-sm text-gray-100 tabular-nums">
            {shown && shown.value !== null ? format(shown.value) : 'No data'}
          </span>
          {near && <span className="ml-2">{new Date(near.at).toLocaleString()}</span>}
        </span>
      </figcaption>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        preserveAspectRatio="none"
        className="mt-2 w-full h-[72px] touch-none"
        role="img"
        aria-label={`${title}. ${latest ? `Latest ${format(latest.value)}` : 'No data'}`}
        onPointerMove={follow}
        onPointerLeave={() => setNear(null)}
      >
        <line
          x1="0"
          x2={WIDTH}
          y1={HEIGHT - 3}
          y2={HEIGHT - 3}
          stroke="#374151"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d={path}
          fill="none"
          stroke="#3987e5"
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        {/* A line of no length with round ends: a dot the stretched drawing cannot distort. */}
        {shown && shown.value !== null && (
          <path
            d={`M${x(shown.at)} ${y(shown.value)}h0`}
            stroke="#3987e5"
            strokeWidth="8"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {near && near.value !== null && (
          <line
            x1={x(near.at)}
            x2={x(near.at)}
            y1="0"
            y2={HEIGHT}
            stroke="#9ca3af"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </figure>
  )
}
