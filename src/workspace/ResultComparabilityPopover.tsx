import { Popover } from '@base-ui/react/popover'
import { useCallback, useState } from 'react'
import type { ResultComparabilityNotice } from './resultComparability.ts'
import './DataReferenceTab.css'

export default function ResultComparabilityPopover({ notices }: { notices: readonly ResultComparabilityNotice[] }) {
  const [pane, setPane] = useState<HTMLElement | null>(null)
  const locatePane = useCallback((trigger: HTMLButtonElement | null) => {
    setPane(trigger?.closest<HTMLElement>('.sky-map, .shared-sky') ?? trigger?.parentElement ?? null)
  }, [])
  if (!notices.length) return null
  return (
    <Popover.Root>
      <Popover.Trigger ref={locatePane} className="result-comparability-trigger">
        Comparability ({notices.length})
      </Popover.Trigger>
      {pane && (
        <Popover.Portal container={pane} className="result-comparability-portal">
          <Popover.Positioner
            side="top"
            align="end"
            sideOffset={5}
            collisionBoundary={pane}
            collisionPadding={6}
            className="result-comparability-positioner"
          >
            <Popover.Popup className="result-comparability-popup" finalFocus>
              <header>
                <Popover.Title>Result comparability</Popover.Title>
                <Popover.Close aria-label="Close result comparability">Close</Popover.Close>
              </header>
              <ul>
                {notices.map(item => (
                  <li key={item.id}>
                    <span className="data-reference-badge">{item.classification ?? 'Contextual'}</span>
                    <div>
                      <strong>{item.earthField}</strong> ↔ {item.body === 'moon' ? 'Moon' : 'Mars'} ·{' '}
                      <strong>{item.planetaryField}</strong>
                    </div>
                    <p>{item.warning}</p>
                  </li>
                ))}
              </ul>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  )
}
