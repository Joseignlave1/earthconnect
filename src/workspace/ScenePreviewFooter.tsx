import { useId, useState, type ReactNode } from 'react'
import { EarthComparisonPanel } from './EarthComparisonPanel.tsx'
import { ExportResults } from './ExportResults.tsx'
import ResultComparabilityPopover from './ResultComparabilityPopover.tsx'
import type { useEarthWorkspace } from './useEarthWorkspace'

export type Projection = 'globe' | 'plane'
export type SceneEngine = ReturnType<typeof useEarthWorkspace>

export type SceneStatus = {
  progress: string | false
  partial: boolean
  shaderError?: string
  error: string
  retry: () => void
}

function inspectionReading(inspection: NonNullable<SceneEngine['inspection']>, shaderActive: boolean) {
  const scoreLabel = shaderActive ? 'score' : 'similarity'
  const inspectionScore =
    inspection.score == null
      ? shaderActive
        ? 'Score unavailable'
        : 'Similarity unavailable'
      : `${(100 * inspection.score).toFixed(1)}% ${scoreLabel}`
  const inspectionElevation =
    inspection.elevation == null ? undefined : `${Math.round(inspection.elevation).toLocaleString()} m`
  return { inspectionScore, inspectionElevation }
}

export function SceneInspection({
  inspection,
  shaderActive,
  formatPoint,
  footer,
  children,
}: {
  inspection: NonNullable<SceneEngine['inspection']>
  shaderActive: boolean
  formatPoint: (point: { latitude: number; longitude: number }) => string
  footer?: boolean
  children?: ReactNode
}) {
  const { inspectionScore, inspectionElevation } = inspectionReading(inspection, shaderActive)
  if (footer) {
    return (
      <div className="sky-preview-reading">
        <span>{formatPoint(inspection)}</span>
        <span>{inspectionScore}</span>
        {inspectionElevation && <span title="Elevation">{inspectionElevation}</span>}
        {children}
      </div>
    )
  }
  return (
    <div className="sky-inspection sky-glass">
      <strong>{formatPoint(inspection)}</strong>
      <div>
        <span>{inspectionScore}</span>
        {inspectionElevation && <span>{inspectionElevation}</span>}
        {children}
      </div>
    </div>
  )
}

function StandaloneEarthActions({
  engine,
  fileId,
  source,
  compareOpen,
  comparisonId,
  onToggleCompare,
}: {
  engine: SceneEngine
  fileId?: string
  source: string
  compareOpen: boolean
  comparisonId: string
  onToggleCompare: () => void
}) {
  if (!fileId) return null
  const showExport = engine.ready || engine.exportSnapshot != null
  if (!engine.ready && !showExport) return null
  return (
    <div className="sky-standalone-actions sky-glass">
      {engine.ready && (
        <button type="button" aria-expanded={compareOpen} aria-controls={comparisonId} onClick={onToggleCompare}>
          Compare
        </button>
      )}
      {showExport && (
        <ExportResults
          fileId={fileId}
          snapshot={engine.exportSnapshot}
          source={source}
          latestRunId={engine.lastRunId}
          busy={engine.busy}
        />
      )}
    </div>
  )
}

export function SceneEarthTools({
  projection,
  project,
  engine,
  regionControl,
  fileId,
  source,
  formatPoint,
  hidden,
}: {
  projection: Projection
  project: (projection: Projection) => void
  engine: SceneEngine
  regionControl: ReactNode
  fileId?: string
  source: string
  formatPoint: (point: { latitude: number; longitude: number }) => string
  hidden: boolean
}) {
  const [compareOpen, setCompareOpen] = useState(false)
  const comparisonId = useId()
  return (
    <div className="sky-earth-tools" hidden={hidden}>
      {engine.ready && (
        <div className="sky-projection sky-glass" role="group" aria-label="Earth projection">
          <button type="button" aria-pressed={projection === 'globe'} onClick={() => project('globe')}>
            Globe
          </button>
          <button type="button" aria-pressed={projection === 'plane'} onClick={() => project('plane')}>
            Flat map
          </button>
        </div>
      )}
      {regionControl}
      <StandaloneEarthActions
        engine={engine}
        fileId={fileId}
        source={source}
        compareOpen={compareOpen}
        comparisonId={comparisonId}
        onToggleCompare={() => setCompareOpen(open => !open)}
      />
      {engine.ready && engine.shaderActive && engine.comparability.length > 0 && (
        <ResultComparabilityPopover notices={engine.comparability} />
      )}
      {fileId && (
        <EarthComparisonPanel
          id={comparisonId}
          open={engine.ready && !hidden && compareOpen}
          engine={engine}
          formatPoint={formatPoint}
        />
      )}
      {engine.ready && engine.mapName && (
        <aside
          className="sky-legend sky-glass"
          aria-label={engine.shaderActive ? 'Relative score' : 'Relative similarity'}
        >
          <strong>{engine.shaderActive ? 'Relative score' : 'Relative similarity'}</strong>
          <i aria-hidden="true" />
          <div>
            <span>Lower</span>
            <span>Higher</span>
          </div>
        </aside>
      )}
    </div>
  )
}

function FooterEarthActions({
  engine,
  projection,
  project,
  regionControl,
  fileId,
  source,
  compareOpen,
  comparisonId,
  onToggleCompare,
}: {
  engine: SceneEngine
  projection: Projection
  project: (projection: Projection) => void
  regionControl: ReactNode
  fileId?: string
  source: string
  compareOpen: boolean
  comparisonId: string
  onToggleCompare: () => void
}) {
  const toggleProjection = projection === 'globe' ? 'plane' : 'globe'
  return (
    <>
      <button
        type="button"
        title={projection === 'globe' ? 'Switch to flat map' : 'Switch to globe'}
        onClick={() => project(toggleProjection)}
      >
        {projection === 'globe' ? 'Globe' : 'Flat map'}
      </button>
      <button type="button" aria-expanded={compareOpen} aria-controls={comparisonId} onClick={onToggleCompare}>
        Compare
      </button>
      {regionControl}
      {engine.shaderActive && engine.comparability.length > 0 && (
        <ResultComparabilityPopover notices={engine.comparability} />
      )}
      {fileId && (
        <ExportResults
          fileId={fileId}
          snapshot={engine.exportSnapshot}
          source={source}
          latestRunId={engine.lastRunId}
          busy={engine.busy}
        />
      )}
      {engine.mapName && (
        <div className="sky-preview-legend">
          <span>{engine.shaderActive ? 'Relative score' : 'Relative similarity'}</span>
          <span
            className="sky-preview-ramp"
            role="img"
            aria-label="Lower scores in dark purple to higher scores in pale yellow"
          >
            <span aria-hidden="true">Lower</span>
            <i />
            <span aria-hidden="true">Higher</span>
          </span>
        </div>
      )}
    </>
  )
}

function FooterStatus({ progress, partial, shaderError, error, retry }: SceneStatus) {
  return (
    <>
      {progress && <span role="status">{progress}</span>}
      {partial && (
        <span className="sky-preview-warning" role="status">
          Planetary point coverage is partial.
        </span>
      )}
      {(error || shaderError !== undefined) && (
        <div className="sky-preview-error">
          <span role="alert">{error || shaderError}</span>
          {error && (
            <button type="button" onClick={retry}>
              Retry
            </button>
          )}
        </div>
      )}
    </>
  )
}

export function ScenePreviewFooter({
  pointPicker,
  inspectButton,
  regionControl,
  earth,
  engine,
  projection,
  project,
  fileId,
  source,
  formatPoint,
  status,
}: {
  pointPicker: ReactNode
  inspectButton: ReactNode
  regionControl: ReactNode
  earth: boolean
  engine: SceneEngine
  projection: Projection
  project: (projection: Projection) => void
  fileId?: string
  source: string
  formatPoint: (point: { latitude: number; longitude: number }) => string
  status: SceneStatus
}) {
  const [compareOpen, setCompareOpen] = useState(false)
  const comparisonId = useId()
  const showEarthTools = earth && engine.ready
  const showRecoveringExport = Boolean(earth && !engine.ready && fileId && engine.exportSnapshot)
  return (
    <footer className="sky-preview-footer" aria-label="Preview controls and status">
      {pointPicker}
      {!earth && inspectButton}
      {showEarthTools && (
        <FooterEarthActions
          engine={engine}
          projection={projection}
          project={project}
          regionControl={regionControl}
          fileId={fileId}
          source={source}
          compareOpen={compareOpen}
          comparisonId={comparisonId}
          onToggleCompare={() => setCompareOpen(open => !open)}
        />
      )}
      {showRecoveringExport && fileId && (
        <ExportResults
          fileId={fileId}
          snapshot={engine.exportSnapshot}
          source={source}
          latestRunId={engine.lastRunId}
          busy={engine.busy}
        />
      )}
      {earth && engine.inspection && (
        <SceneInspection
          inspection={engine.inspection}
          shaderActive={engine.shaderActive}
          formatPoint={formatPoint}
          footer
        >
          {inspectButton}
        </SceneInspection>
      )}
      <FooterStatus {...status} />
      <EarthComparisonPanel
        id={comparisonId}
        open={showEarthTools && compareOpen}
        engine={engine}
        formatPoint={formatPoint}
      />
    </footer>
  )
}
