import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { devWarn } from '../lib/devLog'
import { markNotificationRead, watchNotifications, type AppNotification } from '../lib/notifications'

/** Bell with an unread count; opens a short list of the student's messages. */
export function NotificationBell({ uid }: { uid: string }) {
  const navigate = useNavigate()
  const [items, setItems] = useState<AppNotification[]>([])
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => watchNotifications(uid, setItems), [uid])

  useEffect(() => {
    if (!open) return
    function onDown(e: PointerEvent) { if (!rootRef.current?.contains(e.target as Node)) setOpen(false) }
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') setOpen(false) }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('pointerdown', onDown); window.removeEventListener('keydown', onKey) }
  }, [open])

  const unread = items.filter((n) => !n.read).length

  function openItem(n: AppNotification) {
    if (!n.read) void markNotificationRead(n.id).catch((e) => devWarn('could not mark notification read', e))
    setOpen(false)
    navigate(n.link)
  }

  return (
    <div className="notif" ref={rootRef}>
      <button type="button" className="notif-bell" aria-expanded={open} aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'} onClick={() => setOpen((o) => !o)}>
        <span aria-hidden>🔔</span>
        {unread > 0 && <span className="notif-count" aria-hidden>{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="notif-panel">
          {items.length === 0 ? <p className="muted small" style={{ margin: 0, padding: '0.75rem' }}>No notifications</p> : items.map((n) => (
            <button key={n.id} type="button" className={`notif-item${n.read ? '' : ' unread'}`} onClick={() => openItem(n)}>
              <strong>{n.title}</strong>
              <span className="muted small">{n.body}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
