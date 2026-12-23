import * as webpush from 'web-push';

// Only the browser makers' push services, so a made-up subscription cannot point the server elsewhere.
const HOSTS = /^(fcm\.googleapis\.com|.+\.push\.services\.mozilla\.com|.+\.notify\.windows\.com|.+\.push\.apple\.com)$/;

export function validSubscription(s) {
  let url;
  try { url = new URL(s.endpoint); } catch { return false; }
  return url.protocol === 'https:' && !url.port && HOSTS.test(url.hostname) && s.endpoint.length < 1000
    && /^[\w-]{80,100}=*$/.test(s.keys?.p256dh) && /^[\w-]{20,30}=*$/.test(s.keys?.auth);
}

export function vapidKeys(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'vapid'").get();
  if (row) return JSON.parse(row.value);
  const keys = webpush.generateVAPIDKeys();
  db.prepare("INSERT INTO settings VALUES ('vapid', ?)").run(JSON.stringify(keys));
  return keys;
}

export const sender = (keys, contact = 'mailto:admin@example.com') => (subscription, payload, ttl) =>
  webpush.sendNotification(subscription, JSON.stringify(payload), {
    TTL: ttl, urgency: 'high', timeout: 15_000,
    vapidDetails: { subject: contact, publicKey: keys.publicKey, privateKey: keys.privateKey },
  });
