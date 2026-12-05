import type { ShownResult } from './earthWorkspaceSession.ts'

export default function ResultComparability({
  earth,
  active,
  result,
}: {
  earth: boolean
  active: boolean
  result: ShownResult | null
}) {
  if (!earth || !active || !result) return null
  const { comparability: notices } = result
  return (
    <details className="sky-comparability-notices">
      <summary>{notices.length ? `Comparability limits (${notices.length})` : 'No mapped cross-body fields detected'}</summary>
      {notices.length ? (
        <ul>
          {notices.map(item => (
            <li key={item.id}>
              <div>
                <strong>{item.earthField}</strong>
                <span aria-hidden="true"> ↔ </span>
                <strong>{item.body === 'moon' ? 'Moon' : 'Mars'} · {item.planetaryField}</strong>
                <span className={`sky-comparability-class sky-comparability-class--${item.classification ?? 'contextual'}`}>
                  {item.classification ?? 'Contextual only'}
                </span>
              </div>
              <p>{item.warning}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p>This result has no detected Earth-to-body variable pair with a documented comparability limit.</p>
      )}
    </details>
  )
}
