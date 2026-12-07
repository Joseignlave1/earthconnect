import { useCallback, useId, useRef, useState } from 'react'
import { InspectPointButton, PointInspectionPanel } from './PointInspectionPanel.tsx'
import type { Coordinates, InspectionPoint, InspectionReaders } from './pointInspection.ts'

type InspectionEngine = InspectionReaders & {
  inspection: (Coordinates & { elevation: number | null; score: number | null }) | null
  shaderActive: boolean
}

export function usePointInspection(
  body: InspectionPoint['body'],
  sourcePoint: Coordinates | undefined,
  engine: InspectionEngine,
  formatPoint: (point: Coordinates) => string,
  visible = true,
) {
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const point = body === 'earth' ? engine.inspection : sourcePoint
  const close = useCallback(() => {
    setExpanded(false)
    buttonRef.current?.focus({ preventScroll: true })
  }, [])
  if (!point) return { button: null, panel: null }
  const open = expanded && visible

  return {
    button: (
      <InspectPointButton
        panelId={panelId}
        open={open}
        buttonRef={buttonRef}
        onToggle={() => setExpanded(open => !open)}
      />
    ),
    panel: (
      <PointInspectionPanel
        id={panelId}
        open={open}
        point={{ body, latitude: point.latitude, longitude: point.longitude }}
        visualElevation={engine.inspection?.elevation ?? null}
        score={engine.inspection?.score ?? null}
        shaderActive={engine.shaderActive}
        readers={engine}
        formatPoint={formatPoint}
        onClose={close}
      />
    ),
  }
}
