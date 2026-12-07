import { Tabs } from '@base-ui/react/tabs'
import { useEffect, useState } from 'react'
import { friendlyApiError, planetaryLayerMetadata } from '../earthIndexApi.ts'
import type { BodyId } from '../explorerData.ts'
import {
  COMPARABILITY_POLICY,
  contextualOnlyEarthFields,
  contextualOnlyPlanetaryFields,
  VARIABLE_COMPARISONS,
} from './comparability.ts'
import { earthVariableMetadata, planetaryVariableMetadata, type VariableMetadata } from './variableMetadata.ts'
import type { WorkspaceAssets } from './workspaceAssets.ts'
import './DataReferenceTab.css'

type Body = 'earth' | BodyId
type ReferenceAssets = WorkspaceAssets & { readonly scoreDataset?: { readonly manifestSha256: string } }
const bodyNames = { earth: 'Earth', moon: 'Moon', mars: 'Mars' }

function SourceDetails({ source }: { source: VariableMetadata['sources'][number] }) {
  return (
    <section className="data-reference-source">
      <h4>
        {source.url ? (
          <a href={source.url} target="_blank" rel="noreferrer">
            {source.name}
          </a>
        ) : (
          source.name
        )}
      </h4>
      <dl>
        {Object.entries({
          Coverage: source.coverage,
          Resolution: source.resolution,
          Quality: source.quality,
          'Product notes': source.notes,
        }).map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function VariableList({ variables, body }: { variables: readonly VariableMetadata[]; body: Body }) {
  return (
    <ul className="data-reference-list">
      {variables.map(variable => (
        <li key={variable.id}>
          <details>
            <summary>
              <code>{variable.name}</code> <span>{variable.unit}</span>
            </summary>
            <p>{variable.definition}</p>
            {variable.method && <p>{variable.method}</p>}
            {variable.sources.map((source, index) => (
              <SourceDetails key={index} source={source} />
            ))}
            {body !== 'earth' && !variable.sources.length && (
              <p>No matching layer in the loaded {bodyNames[body]} pack.</p>
            )}
          </details>
        </li>
      ))}
    </ul>
  )
}

type LayerResult = { assets?: WorkspaceAssets } & ({ variables: readonly VariableMetadata[] } | { error: string })

function PlanetaryCatalog({ assets, body, retry }: { assets?: WorkspaceAssets; body: BodyId; retry: () => void }) {
  const [result, setResult] = useState<LayerResult>()
  useEffect(() => {
    const controller = new AbortController()
    void planetaryLayerMetadata(assets, body, controller.signal)
      .then(layers => {
        if (!controller.signal.aborted) setResult({ assets, variables: planetaryVariableMetadata(body, layers) })
      })
      .catch(reason => {
        if (!controller.signal.aborted) setResult({ assets, error: friendlyApiError(reason) })
      })
    return () => controller.abort()
  }, [assets, body])
  if (!result || result.assets !== assets) return <p role="status">Loading {bodyNames[body]} layer metadata…</p>
  if ('error' in result)
    return (
      <div className="data-reference-error">
        <p role="alert">
          Could not load {bodyNames[body]} layer metadata. {result.error}
        </p>
        <button type="button" onClick={retry}>
          Retry
        </button>
      </div>
    )
  return <VariableList variables={result.variables} body={body} />
}

function MetadataCatalog({ assets, scoreDatasetSha256 }: ReferenceProps) {
  const [body, setBody] = useState<Body>('earth')
  const [attempt, setAttempt] = useState(0)
  return (
    <>
      <div role="group" aria-label="Body" className="data-reference-bodies">
        {(['earth', 'moon', 'mars'] as const).map(value => (
          <button type="button" key={value} aria-pressed={body === value} onClick={() => setBody(value)}>
            {bodyNames[value]}
          </button>
        ))}
      </div>
      {body === 'earth' ? (
        <VariableList
          body={body}
          variables={earthVariableMetadata(scoreDatasetSha256 ?? assets?.scoreDataset?.manifestSha256)}
        />
      ) : (
        <PlanetaryCatalog key={body + attempt} assets={assets} body={body} retry={() => setAttempt(i => i + 1)} />
      )}
    </>
  )
}

function ComparabilityGuide() {
  return (
    <>
      <h2>Comparability classes</h2>
      <dl className="data-reference-policy">
        {COMPARABILITY_POLICY.map(item => (
          <div key={item.classification}>
            <dt>
              <span className="data-reference-badge">{item.classification}</span>
            </dt>
            <dd>{item.definition}</dd>
          </div>
        ))}
      </dl>
      <div className="data-reference-table">
        <table>
          <caption>Documented Earth-to-body comparisons</caption>
          <thead>
            <tr>
              {['Earth variable', 'Body counterpart', 'Class', 'Interpretation'].map(label => (
                <th scope="col" key={label}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {VARIABLE_COMPARISONS.map(item => (
              <tr key={item.body + item.earthField}>
                <th scope="row">
                  <code>{item.earthField}</code>
                </th>
                <td>
                  {bodyNames[item.body]} · <code>{item.planetaryField}</code>
                </td>
                <td>
                  <span className="data-reference-badge">{item.classification}</span>
                </td>
                <td>{item.warning}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h2>Outside the default Earth Index mapping</h2>
      <p>
        Earth’s <code>surface_range_c</code> and planetary <code>temperature.range_k</code> both express temperature
        differences. A difference of 1 K equals 1 °C. Earth uses accepted MODIS composite extrema, the Moon uses Diviner
        composites, and Mars uses modeled annual extrema.
      </p>
      <dl>
        {(['earth', 'moon', 'mars'] as const).map(body => (
          <div key={body}>
            <dt>{bodyNames[body]}</dt>
            <dd>
              <code>
                {(body === 'earth' ? contextualOnlyEarthFields() : contextualOnlyPlanetaryFields(body)).join(', ')}
              </code>
            </dd>
          </div>
        ))}
      </dl>
    </>
  )
}

type ReferenceProps = { assets?: ReferenceAssets; scoreDatasetSha256?: string }

export default function DataReferenceTab(props: ReferenceProps) {
  return (
    <Tabs.Root defaultValue="metadata" className="data-reference">
      <Tabs.List aria-label="Data reference" className="data-reference-tabs">
        <Tabs.Tab value="metadata">Variable Metadata</Tabs.Tab>
        <Tabs.Tab value="guide">Comparability Guide</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="metadata" className="data-reference-panel">
        <MetadataCatalog {...props} />
      </Tabs.Panel>
      <Tabs.Panel value="guide" className="data-reference-panel">
        <ComparabilityGuide />
      </Tabs.Panel>
    </Tabs.Root>
  )
}
