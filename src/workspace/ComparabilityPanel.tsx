import {
  COMPARABILITY_POLICY,
  contextualOnlyEarthFields,
  contextualOnlyPlanetaryFields,
  VARIABLE_COMPARISONS,
  type ComparabilityClass,
} from './comparability.ts'
import './ComparabilityPanel.css'

const classLabels: Record<ComparabilityClass, string> = {
  direct: 'Direct',
  derived: 'Derived',
  conceptual: 'Conceptual',
}

export default function ComparabilityPanel() {
  return (
    <details className="comparability-panel">
      <summary>Comparability guide</summary>
      <section className="comparability-panel__content" aria-label="Variable comparability classifications">
        <header>
          <h2>Comparability classes</h2>
          <p>
            Classes describe a specific Earth-to-body comparison. They are not inferred from the catalog’s
            <code> native / derived / summary </code> data-origin categories.
          </p>
        </header>
        <ul className="comparability-panel__policy">
          {COMPARABILITY_POLICY.map(item => (
            <li key={item.classification}>
              <span className={`comparability-panel__badge comparability-panel__badge--${item.classification}`}>
                {classLabels[item.classification]}
              </span>
              <span>{item.definition}</span>
            </li>
          ))}
        </ul>
        <p className="comparability-panel__direct-note">
          No current Earth-to-body pair meets the strict direct-comparison rule; no pair is labeled direct.
        </p>
        <div className="comparability-panel__table-wrap">
          <table>
            <thead>
              <tr><th scope="col">Earth variable</th><th scope="col">Body counterpart</th><th scope="col">Class</th><th scope="col">Limits and warnings</th></tr>
            </thead>
            <tbody>
              {VARIABLE_COMPARISONS.map(item => (
                <tr key={`${item.earthField}:${item.body}:${item.planetaryField}`}>
                  <th scope="row"><code>{item.earthField}</code></th>
                  <td><strong>{item.body === 'moon' ? 'Moon' : 'Mars'}</strong> · <code>{item.planetaryField}</code></td>
                  <td><span className={`comparability-panel__badge comparability-panel__badge--${item.classification}`}>
                    {classLabels[item.classification]}
                  </span></td>
                  <td>{item.warning}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <section className="comparability-panel__contextual" aria-label="Contextual fields without an Earth-indexed counterpart">
          <h3>Contextual only · no mapped counterpart</h3>
          <p>Earth Index documents these channels as contextual evidence. They are not assigned a comparability class.</p>
          <div>
            <p><strong>Earth</strong><br /><code>{contextualOnlyEarthFields().join(', ') || 'None'}</code></p>
            <p><strong>Moon</strong><br /><code>{contextualOnlyPlanetaryFields('moon').join(', ') || 'None'}</code></p>
            <p><strong>Mars</strong><br /><code>{contextualOnlyPlanetaryFields('mars').join(', ') || 'None'}</code></p>
          </div>
        </section>
      </section>
    </details>
  )
}
