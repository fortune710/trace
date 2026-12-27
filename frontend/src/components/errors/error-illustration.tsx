import { useId } from "react"

// A code window torn apart at the line that failed.
const tear = "M166 44L153 72L167 90L151 124L163 142L156 164"

const halves = [
  {
    side: "left",
    outline:
      "M84 44H166L153 72L167 90L151 124L163 142L156 164H84C77.4 164 72 158.6 72 152V56C72 49.4 77.4 44 84 44Z",
    transform: "translate(-9 2) rotate(-4 114 104)",
  },
  {
    side: "right",
    outline:
      "M166 44H236C242.6 44 248 49.4 248 56V152C248 158.6 242.6 164 236 164H156L163 142L151 124L167 90L153 72Z",
    transform: "translate(9 -2) rotate(4 206 104)",
  },
]

const windowDots = [85, 94, 103]

const lineNumbers = [74, 90, 122, 138]

const codeBars = [
  { x: 100, y: 74, width: 40, opacity: 0.6 },
  { x: 146, y: 74, width: 62, opacity: 0.18 },
  { x: 112, y: 90, width: 84, opacity: 0.18 },
  { x: 202, y: 90, width: 26, opacity: 0.34 },
  { x: 112, y: 122, width: 34, opacity: 0.34 },
  { x: 152, y: 122, width: 54, opacity: 0.18 },
  { x: 100, y: 138, width: 56, opacity: 0.18 },
  { x: 170, y: 138, width: 40, opacity: 0.34 },
]

function CodeWindowContent() {
  return (
    <>
      <path
        d="M72 64H248"
        className="stroke-foreground"
        strokeOpacity={0.08}
      />
      {windowDots.map((x) => (
        <circle
          key={x}
          cx={x}
          cy={54}
          r={2.5}
          fill="#464a4d"
        />
      ))}
      {lineNumbers.map((y) => (
        <rect
          key={y}
          x={83}
          y={y}
          width={8}
          height={5}
          rx={2.5}
          className="fill-foreground"
          fillOpacity={0.1}
        />
      ))}

      {/* The line that failed */}
      <rect
        x={72}
        y={100}
        width={176}
        height={17}
        className="fill-destructive"
        fillOpacity={0.14}
      />
      <rect
        x={83}
        y={106}
        width={8}
        height={5}
        rx={2.5}
        className="fill-destructive"
      />
      <rect
        x={112}
        y={106}
        width={104}
        height={5}
        rx={2.5}
        className="fill-destructive"
      />

      {codeBars.map((bar) => (
        <rect
          key={`${bar.x}-${bar.y}`}
          x={bar.x}
          y={bar.y}
          width={bar.width}
          height={5}
          rx={2.5}
          className="fill-foreground"
          fillOpacity={bar.opacity}
        />
      ))}
    </>
  )
}

export function ErrorIllustration({ className }: { className?: string }) {
  const id = useId()
  const glowId = `${id}-glow`

  return (
    <svg
      viewBox="0 0 320 208"
      fill="none"
      aria-hidden="true"
      data-slot="error-illustration"
      className={className}
    >
      <defs>
        <radialGradient id={glowId}>
          <stop
            offset="0"
            style={{ stopColor: "var(--destructive)" }}
            stopOpacity={0.2}
          />
          <stop
            offset="0.45"
            style={{ stopColor: "var(--destructive)" }}
            stopOpacity={0.06}
          />
          <stop
            offset="1"
            style={{ stopColor: "var(--destructive)" }}
            stopOpacity={0}
          />
        </radialGradient>
        {halves.map((half) => (
          <clipPath
            key={half.side}
            id={`${id}-${half.side}`}
          >
            <path d={half.outline} />
          </clipPath>
        ))}
      </defs>

      <ellipse
        cx={160}
        cy={104}
        rx={124}
        ry={88}
        fill={`url(#${glowId})`}
      />

      {halves.map((half) => (
        <g
          key={half.side}
          transform={half.transform}
        >
          <path
            d={half.outline}
            className="fill-card"
          />
          <g clipPath={`url(#${id}-${half.side})`}>
            <CodeWindowContent />
          </g>
          <path
            d={half.outline}
            className="stroke-foreground"
            strokeOpacity={0.16}
          />
          <path
            d={tear}
            className="stroke-destructive"
            strokeWidth={1.25}
            strokeLinejoin="round"
          />
        </g>
      ))}

      {/* Fragments shaken loose from the tear */}
      <path
        d="M155 27L165 22L163 34Z"
        className="fill-popover stroke-foreground"
        strokeOpacity={0.22}
        strokeLinejoin="round"
      />
      <path
        d="M174 14L179 16L175 20Z"
        className="fill-destructive"
      />
      <path
        d="M153 181L161 178L159 188Z"
        className="fill-popover stroke-foreground"
        strokeOpacity={0.18}
        strokeLinejoin="round"
      />
    </svg>
  )
}
