/**
 * Device class of a storefront request, read from its User-Agent — the same
 * signal GA4's deviceCategory uses. Stored as `device` on user_tracking rows
 * (signups, logins, popup views, cart adds) so the User Activity page can split
 * them into desktop and mobile. Rows written before Nov 2026 have no `device`.
 *
 *   'app'     the Lucira mobile app (same test as routes/cart.js)
 *   'tablet'  iPad / Android tablet / Kindle. iPadOS Safari sends a desktop
 *             Mac User-Agent by default, so most iPads land in 'desktop'.
 *   'mobile'  phones
 *   'desktop' everything else, including bots
 *   'unknown' no User-Agent header at all
 */

const APP_RE = /MobileApp|Expo|ReactNative/i;
const TABLET_RE = /iPad|Tablet|PlayBook|Silk|Kindle|Android(?!.*Mobile)/i;
const MOBILE_RE = /Mobi|iPhone|iPod|Android|Windows Phone|BlackBerry|Opera Mini|IEMobile/i;

function deviceFromUserAgent(userAgent) {
  const ua = String(userAgent || '');
  if (!ua) return 'unknown';
  if (APP_RE.test(ua)) return 'app';
  if (TABLET_RE.test(ua)) return 'tablet';
  if (MOBILE_RE.test(ua)) return 'mobile';
  return 'desktop';
}

/** { device, userAgent } to merge into a tracking row. */
function deviceFields(request) {
  const userAgent = String(request?.headers?.['user-agent'] || '').slice(0, 300);
  return { device: deviceFromUserAgent(userAgent), userAgent };
}

module.exports = { deviceFromUserAgent, deviceFields };
