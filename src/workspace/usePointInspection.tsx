import { useId, useRef, useState } from 'react'
import { InspectPointButton, PointInspectionPanel } from './PointInspectionPanel.tsx'
import type { WorkspaceState } from './earthWorkspaceSession.ts'
import type { InspectionPoint, InspectionReaders } from './pointInspection.ts'

type Coordinates = Pick<InspectionPoint, 'latitude' | 'longitude'>

export function usePointInspection(
  body: InspectionPoint['body'],
  sourcePoint: Coordinates | undefined,
  engine: InspectionReaders & Pick<WorkspaceState, 'inspection' | 'shaderActive'>,
  formatPoint: (point: Coordinates) => string,
  visible = true,
) {
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const point = body === 'earth' ? engine.inspection : sourcePoint
  if (!point) return { button: null, panel: null }
  const open = expanded && visible

  function close() {
    setExpanded(false)
    buttonRef.current?.focus()
  }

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
