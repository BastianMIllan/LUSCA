import { useState } from 'react'
import { Creature } from '@/components/creature/Creature'

export default function Observatory() {
  const [sel, setSel] = useState<number | null>(null)
  return (
    <div style={{ height: 'calc(100dvh - var(--bar-h) - var(--status-h))' }}>
      <Creature variant="observatory" interactive labels selected={sel} onSelect={setSel} />
    </div>
  )
}
