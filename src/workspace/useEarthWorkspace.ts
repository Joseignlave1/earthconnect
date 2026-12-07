import { useCallback, useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react'
import type { BodyId } from '../explorerData.ts'
import type { WorkspaceAssets } from './workspaceAssets.ts'
import type { EarthWorkspaceResources } from './earthWorkspaceResources.ts'
import { EarthWorkspaceSession, initialWorkspaceState, type Commands, type Reference } from './earthWorkspaceSession.ts'

const defaultInitialView = { latitude: 36, longitude: 95 }

export function useEarthWorkspace(
  canvasRef: RefObject<HTMLCanvasElement | null>,
  assets: WorkspaceAssets,
  onSourcePick?: (body: BodyId, latitude: number, longitude: number) => void,
  resources?: EarthWorkspaceResources,
  initialView = defaultInitialView,
) {
  const [state, setState] = useState(initialWorkspaceState)
  const commands = useRef<Commands>(null)
  const place = useCallback<Commands['place']>(reference => commands.current?.place(reference), [])
  const pickSourceAt = useCallback<Commands['pickSourceAt']>((...args) => commands.current?.pickSourceAt(...args), [])
  const freezePoint = useCallback<Commands['freezePoint']>(
    (...args) =>
      commands.current?.freezePoint(...args) ?? Promise.reject(new Error('The point sampler is still starting.')),
    [],
  )
  const readPoint = useCallback<Commands['readPoint']>(
    (...args) =>
      commands.current?.readPoint(...args) ?? Promise.reject(new Error('The point sampler is still starting.')),
    [],
  )
  const retry = useCallback(() => commands.current?.retry(), [])
  const setProjection = useCallback<Commands['setProjection']>(
    projection => commands.current?.setProjection(projection),
    [],
  )
  const focus = useCallback<Commands['focus']>(body => commands.current?.focus(body), [])
  const focusLocation = useCallback<Commands['focusLocation']>(
    (body, latitude, longitude) => commands.current?.focusLocation(body, latitude, longitude),
    [],
  )
  const runShader = useCallback<Commands['runShader']>(
    (source, region = null) => commands.current?.runShader(source, region),
    [],
  )
  const cancelShader = useCallback(() => commands.current?.cancelShader() ?? false, [])
  const topSites = useCallback<Commands['topSites']>(limit => commands.current?.topSites(limit) ?? null, [])
  const readCellAt = useCallback<Commands['readCellAt']>(
    (...args) =>
      commands.current?.readCellAt(...args) ?? Promise.reject(new Error('The Earth workspace is still starting.')),
    [],
  )
  const runStatus = useCallback(() => commands.current?.runStatus() ?? { source: null, lastRunId: 0 }, [])
  const runningSource = useCallback(() => runStatus().source, [runStatus])
  const shownResult = useCallback(() => commands.current?.shownResult() ?? null, [])
  const scoreAt = useCallback<Commands['scoreAt']>(
    (...args) => commands.current?.scoreAt(...args) ?? Promise.resolve(null),
    [],
  )
  // Listeners follow the session across remounts, so callers subscribe once per preview.
  const settleListeners = useRef(new Set<Parameters<Commands['onRunSettled']>[0]>())
  const onRunSettled = useCallback<Commands['onRunSettled']>(listener => {
    settleListeners.current.add(listener)
    return () => {
      settleListeners.current.delete(listener)
    }
  }, [])
  const reportSourcePick = useEffectEvent((body: BodyId, point: Pick<Reference, 'latitude' | 'longitude'>) => {
    onSourcePick?.(body, point.latitude, point.longitude)
  })

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const session = new EarthWorkspaceSession(
      canvas,
      assets,
      resources,
      initialView,
      changes => setState(previous => ({ ...previous, ...changes })),
      (body, point) => reportSourcePick(body, point),
    )
    commands.current = session
    const listeners = settleListeners.current
    const stopSettling = session.onRunSettled(settlement => {
      for (const listener of [...listeners]) listener(settlement)
    })
    session.start()
    return () => {
      commands.current = null
      session.dispose()
      stopSettling()
    }
  }, [canvasRef, assets, resources, initialView])

  return {
    ...state,
    place,
    pickSourceAt,
    freezePoint,
    readPoint,
    retry,
    setProjection,
    focus,
    focusLocation,
    runShader,
    cancelShader,
    topSites,
    readCellAt,
    runStatus,
    runningSource,
    shownResult,
    scoreAt,
    onRunSettled,
  }
}
