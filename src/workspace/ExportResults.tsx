import { Menu } from '@base-ui/react/menu'
import { useId } from 'react'
import { downloadResults, type ResultsExportSnapshot } from './resultsExport.ts'

export function ExportResults({
  fileId,
  snapshot,
  source,
  busy,
}: {
  fileId: string
  snapshot: ResultsExportSnapshot | null
  source: string
  busy: boolean
}) {
  const statusId = useId()
  const previous = snapshot && (busy || snapshot.source !== source)
  const status = [snapshot?.sites.length === 0 && 'No results', previous && 'Exports last successful run']
    .filter(Boolean)
    .join(' · ')

  return (
    <>
      <Menu.Root modal={false}>
        <Menu.Trigger disabled={!snapshot} aria-describedby={status ? statusId : undefined}>
          Export results
        </Menu.Trigger>
        {snapshot && (
          <Menu.Portal>
            <Menu.Positioner side="top" align="start" sideOffset={4} className="sky-export-positioner">
              <Menu.Popup className="sky-export-menu" aria-label="Export results">
                <Menu.Item onClick={() => downloadResults(snapshot, 'csv', fileId)}>CSV</Menu.Item>
                <Menu.Item onClick={() => downloadResults(snapshot, 'json', fileId)}>JSON</Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        )}
      </Menu.Root>
      {status && (
        <span id={statusId} role="status">
          {status}
        </span>
      )}
    </>
  )
}
