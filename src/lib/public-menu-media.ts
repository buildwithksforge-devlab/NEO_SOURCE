export const PUBLIC_MENU_IMAGE_PREFIX = "/api/public/menu-image/";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPublicMenuChannel(value: string): boolean {
  return ["delivery", "pickup", "room-service"].includes(value);
}

export function parsePublicMenuImagePath(pathname: string) {
  if (!pathname.startsWith(PUBLIC_MENU_IMAGE_PREFIX)) return null;
  const parts = pathname.slice(PUBLIC_MENU_IMAGE_PREFIX.length).split("/");
  const [organizationId, branchId, channel, itemId] = parts;
  if (parts.length !== 4 || !organizationId || !branchId || !channel || !itemId ||
      ![organizationId, branchId, itemId].every((id) => UUID.test(id)) ||
      !isPublicMenuChannel(channel)) return null;
  return { organizationId, branchId, channel, itemId };
}

export function isScopedMenuImage(value: unknown, organizationId: string): value is string {
  if (typeof value !== "string") return false;
  const [owner, object, ...rest] = value.split("/");
  return owner === organizationId && !rest.length &&
    Boolean(object && /^[0-9a-f-]{36}\.[a-z0-9]{1,5}$/i.test(object) && UUID.test(object.slice(0, 36)));
}

export function publicMenuImageUrl(
  image: unknown, organizationId: string, branchId: string, channel: string, itemId: unknown,
): string | null {
  if (typeof image === "string" && /^https:\/\//i.test(image)) return image;
  if (!isScopedMenuImage(image, organizationId) || typeof itemId !== "string") return null;
  const path = `${PUBLIC_MENU_IMAGE_PREFIX}${organizationId}/${branchId}/${channel}/${itemId}`;
  return parsePublicMenuImagePath(path) ? path : null;
}
