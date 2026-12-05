import { useEffect, useState } from 'react'
import { planetaryLayerMetadata } from '../earthIndexApi.ts'
import type { BodyId } from '../explorerData.ts'
import type { Ecp1LayerMeta } from './ecp1Reader.ts'
import type { WorkspaceAssets } from './workspaceAssets.ts'
import { EARTH_VARIABLE_METADATA, planetaryVariableMetadata, type VariableMetadata } from './variableMetadata.ts'
import './VariableMetadataPanel.css'

type BodyTab = 'earth' | BodyId

export default function VariableMetadataPanel({ assets }: { assets: WorkspaceAssets }) {
  const [open, setOpen] = useState(false)
  const [body, setBody] = useState<BodyTab>('earth')
  const [layers, setLayers] = useState<Partial<Record<BodyId, readonly Ecp1LayerMeta[]>>>({})
  const [loaded, setLoaded] = useState<Partial<Record<BodyId, boolean>>>({})
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || body === 'earth' || loaded[body] || error) return
    const controller = new AbortController()
    void planetaryLayerMetadata(assets, body, controller.signal)
      .then(metadata => {
        setLayers(previous => ({ ...previous, [body]: metadata }))
        setLoaded(previous => ({ ...previous, [body]: true }))
      })
      .catch(reason => {
        if (controller.signal.aborted) return
        setError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => controller.abort()
  }, [assets, body, error, loaded, open])

  const variables: readonly VariableMetadata[] = body === 'earth'
    ? EARTH_VARIABLE_METADATA
    : planetaryVariableMetadata(body, layers[body] ?? [])
  const loading = open && body !== 'earth' && !loaded[body] && !error

  return (
    <details className="variable-metadata" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Variable metadata</summary>
      <section className="variable-metadata__panel" aria-label="Variable metadata catalog">
        <header className="variable-metadata__header">
          <div>
            <h2>Variable metadata</h2>
            <p>Unavailable values are identified explicitly; the panel does not infer product metadata.</p>
          </div>
          <nav aria-label="Select planetary body" className="variable-metadata__bodies">
            {(['earth', 'moon', 'mars'] as const).map(tab => (
              <button key={tab} type="button" aria-pressed={body === tab} onClick={() => { setError(''); setBody(tab) }}>
                {tab === 'earth' ? 'Earth' : tab === 'moon' ? 'Moon' : 'Mars'}
              </button>
            ))}
          </nav>
        </header>
        {loading && <p role="status">Loading layer metadata…</p>}
        {error && <p className="variable-metadata__error" role="status">Layer metadata could not be loaded: {error}</p>}
        <ol className="variable-metadata__list">
          {variables.map(variable => (
            <li key={variable.id}>
              <article>
                <h3>{variable.name}</h3>
                <dl>
                  <div><dt>Definition</dt><dd>{variable.definition}</dd></div>
                  <div><dt>Unit</dt><dd>{variable.unit}</dd></div>
                  <div><dt>Body</dt><dd>{variable.body}</dd></div>
                  <div><dt>Coverage</dt><dd>{variable.coverage}</dd></div>
                  <div><dt>Resolution</dt><dd>{variable.resolution}</dd></div>
                  <div><dt>Quality</dt><dd>{variable.quality}</dd></div>
                  <div>
                    <dt>Source</dt>
                    <dd>
                      {variable.sourceUrl
                        ? <a href={variable.sourceUrl} target="_blank" rel="noreferrer">{variable.source}</a>
                        : variable.source}
                    </dd>
                  </div>
                  <div><dt>Version</dt><dd>{variable.version}</dd></div>
                </dl>
              </article>
            </li>
          ))}
        </ol>
      </section>
    </details>
  )
}
