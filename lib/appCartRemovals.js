/**
 * Items removed in the mobile app.
 *
 * The app (lucira-app backend) mirrors its cart into our Mongo `carts` doc after every app
 * cart change and lists the variants it removed in `appRemovedVariantIds`. It cannot reach
 * the shopper's browser-side Shopify cart, so those lines are still there, and the storefront
 * would copy them straight back into Mongo (fetchCart auto-heal, login merge) and from there
 * into the app. A listed variant stays out until the shopper adds it again on the website.
 */

// Numeric Shopify variant id from a gid, a numeric id, or an id with a query string.
function variantKey(id) {
  return String(id ?? '').replace(/.*ProductVariant\//i, '').split('?')[0].trim();
}

function appRemovedKeys(cart) {
  const list = Array.isArray(cart?.appRemovedVariantIds) ? cart.appRemovedVariantIds : [];
  return new Set(list.map(variantKey).filter(Boolean));
}

// Items the app has not removed. Used where the storefront pushes lines into the cart.
function withoutAppRemoved(cart, items = []) {
  const removed = appRemovedKeys(cart);
  if (removed.size === 0) return items;
  return items.filter((item) => !removed.has(variantKey(item?.variantId)));
}

// The shopper added these variants again on the website: stop treating them as removed.
function clearAppRemoved(cart, variantIds = []) {
  if (!cart || !Array.isArray(cart.appRemovedVariantIds) || cart.appRemovedVariantIds.length === 0) return;
  const readded = new Set(variantIds.map(variantKey).filter(Boolean));
  if (readded.size === 0) return;
  cart.appRemovedVariantIds = cart.appRemovedVariantIds.filter((id) => !readded.has(variantKey(id)));
}

// ISO string for a cart's updatedAt, or null when missing/invalid.
function toIsoOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

module.exports = { variantKey, withoutAppRemoved, clearAppRemoved, toIsoOrNull };
