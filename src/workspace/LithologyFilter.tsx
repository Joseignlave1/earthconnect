import { useState } from 'react'
import { LITHOLOGY_CATEGORIES } from './lithologyCategories.ts'
import './LithologyFilter.css'

type LithologyFilterProps = {
  onInsert: (wgsl: string) => void
}

export default function LithologyFilter({ onInsert }: LithologyFilterProps) {
  const [selectedCode, setSelectedCode] = useState('')
  const category = LITHOLOGY_CATEGORIES.find(item => String(item.code) === selectedCode)

  return (
    <section className="lithology-filter" aria-label="Categorical geology filter">
      <label htmlFor="lithology-category">Geology label</label>
      <select
        id="lithology-category"
        value={selectedCode}
        onChange={event => setSelectedCode(event.currentTarget.value)}
      >
        <option value="">Choose a lithology</option>
        {LITHOLOGY_CATEGORIES.map(item => (
          <option key={item.code} value={item.code}>
            {item.label} ({item.shortCode})
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={!category}
        onClick={() => {
          if (!category) return
          onInsert(
            `\n  if (!has_data(cell.dominant_lithology_code) || cell.dominant_lithology_code != ${category.code}.0) { return NO_SCORE; }\n`,
          )
        }}
      >
        Insert filter
      </button>
      <p>Place the cursor inside <code>fn score</code>. The filter excludes missing geology data.</p>
    </section>
  )
}
