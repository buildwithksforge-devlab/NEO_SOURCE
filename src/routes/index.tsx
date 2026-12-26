/**
 * THE NEØ ROOT.
 *
 * Authentication is never the first page of NEØ. This route is public and owns
 * "/" outright: it is not inside the staff shell, so no session lookup, no
 * workspace resolution and no route guard runs before a visitor sees it. The
 * staff workspace lives at /workspace and still gates itself.
 */
import { createFileRoute } from "@tanstack/react-router";
import { FrontDoorScreen } from "@/components/front-door/FrontDoorScreen";
import { canonicalLink, canonicalUrl, robotsDirective } from "@/lib/route-visibility";
import { productIdentity } from "@/lib/product-identity";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: `${productIdentity.name} — hospitality, connected` },
      {
        name: "description",
        content:
          `Find a hotel running on ${productIdentity.name}, then continue as a guest, a member of staff, a business partner or a delivery rider.`,
      },
      { property: "og:title", content: `${productIdentity.name} — hospitality, connected` },
      {
        property: "og:description",
        content: `One entrance to every hotel running on ${productIdentity.name}.`,
      },
      { property: "og:type", content: "website" },
      { property: "og:url", content: canonicalUrl("/") },
      { property: "og:image", content: canonicalUrl("/neo-social-preview.jpg") },
      { property: "og:image:alt", content: `${productIdentity.name} hospitality platform` },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:image", content: canonicalUrl("/neo-social-preview.jpg") },
      { name: "twitter:image:alt", content: `${productIdentity.name} hospitality platform` },
      { name: "robots", content: robotsDirective("/") },
    ],
    links: [canonicalLink("/")],
  }),
  component: FrontDoorScreen,
});
