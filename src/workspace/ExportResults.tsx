import { Menu } from '@base-ui/react/menu'
import { useId } from 'react'
import { downloadResults, exportStatus, type ResultsExportSnapshot } from './resultsExport.ts'

export function ExportResults({
  fileId,
  snapshot,
  source,
  busy,
  latestRunId,
}: {
  fileId: string
  snapshot: ResultsExportSnapshot | null
  source: string
  latestRunId: number
  busy: boolean
}) {
  const statusId = useId()
  const status = exportStatus(snapshot, source, latestRunId, busy)

  return (
    <>
      <Menu.Root modal={false}>
        <Menu.Trigger disabled={!snapshot} aria-describedby={status ? statusId : undefined}>
          Export Earth results
        </Menu.Trigger>
        {snapshot && (
          <Menu.Portal>
            <Menu.Positioner side="top" align="start" sideOffset={4} className="sky-export-positioner">
              <Menu.Popup className="sky-export-menu" aria-label="Export Earth results">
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
