import type { ReactNode } from 'react'
import { Icon } from './Icon'

export interface FolderItem {
  id: string
  name: string
  icon: string
  /** Línea de datos bajo el nombre (p. ej. "12 archivos · 3 tipos"). */
  meta?: ReactNode
  /** 0-1: barra de progreso (opcional). */
  progress?: number
  /** Resaltar la carpeta (algo pendiente para hoy, examen cerca…). */
  hot?: boolean
}

/** Rejilla de carpetas, con el mismo aspecto que las de Ejercicios. */
export function FolderGrid({ items, onOpen, min = 190 }: { items: FolderItem[]; onOpen: (id: string) => void; min?: number }) {
  return (
    <div className="grid-auto" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(min(${min}px, 100%), 1fr))` }}>
      {items.map((it) => (
        <button key={it.id} className={`card pad stack ex-folder ${it.hot ? 'hot' : ''}`} style={{ gap: 10, textAlign: 'left' }} onClick={() => onOpen(it.id)}>
          <span className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
            <Icon name={it.icon} size={18} />
            <span className="grow" style={{ fontWeight: 600, lineHeight: 1.25 }}>{it.name}</span>
          </span>
          {it.meta !== undefined && <span className="xs muted tnum">{it.meta}</span>}
          {it.progress !== undefined && (
            <span className="ex-bar" aria-hidden="true">
              <span style={{ width: `${Math.round(it.progress * 100)}%` }} />
            </span>
          )}
        </button>
      ))}
    </div>
  )
}
