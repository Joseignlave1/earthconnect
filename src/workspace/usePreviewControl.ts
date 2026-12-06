import { useEffect, useLayoutEffect, useRef } from 'react'
import type { BodyId } from '../explorerData'
import type { PreviewControl } from './assistantToolHost.ts'
import type { useEarthWorkspace } from './useEarthWorkspace'

type World = 'earth' | BodyId
type Projection = 'globe' | 'plane'

type SceneControls = {
  engine: ReturnType<typeof useEarthWorkspace>
  body: World
  focus: (body: World) => void
  focusLocation: (body: World, latitude: number, longitude: number) => void
  project: (projection: Projection) => void
  stagePoint: (body: BodyId, latitude: number, longitude: number) => void
}

/** Expose the same actions as the preview's own buttons, always using the latest render. */
export function usePreviewControl(
  controls: SceneControls,
  onControl: ((control: PreviewControl | null) => void) | undefined,
) {
  const latest = useRef(controls)
  useLayoutEffect(() => {
    latest.current = controls
  })
  useEffect(() => {
    if (!onControl) return
    const scene = () => latest.current
    onControl({
      runningSource: () => scene().engine.runningSource(),
      onRunSettled: listener => scene().engine.onRunSettled(listener),
      cancel: () => scene().engine.cancelShader(),
      shownResult: () => scene().engine.shownResult(),
      topSites: limit => scene().engine.topSites(limit),
      scoreAt: (latitude, longitude) => scene().engine.scoreAt(latitude, longitude),
      readCellAt: (latitude, longitude, signal) => scene().engine.readCellAt(latitude, longitude, signal),
      focus: body => scene().focus(body),
      focusLocation: (body, latitude, longitude) => scene().focusLocation(body, latitude, longitude),
      setProjection(projection) {
        const { body, focus, project } = scene()
        if (projection === 'plane' && body !== 'earth') focus('earth')
        project(projection)
        return projection === 'plane' ? 'earth' : body
      },
      place(body, latitude, longitude) {
        scene().stagePoint(body, latitude, longitude)
      },
    })
    return () => onControl(null)
  }, [onControl])
}
