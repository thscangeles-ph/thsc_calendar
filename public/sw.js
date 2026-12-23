// Shows reminders sent by the server, even when the calendar is closed.
self.addEventListener('push', (event) => {
  const { title, body, tag, day } = event.data.json();
  event.waitUntil(self.registration.showNotification(title, { body, tag, renotify: true, icon: '/icon-192.png', data: { day } }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { day } = event.notification.data;
  event.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!open) return self.clients.openWindow(`/?day=${day}`);
    open.postMessage({ day });
    return open.focus();
  })());
});
