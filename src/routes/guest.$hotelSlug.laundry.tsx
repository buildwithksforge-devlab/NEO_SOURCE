import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { GuestPageIntro, GuestScreen, GuestSection } from "@/components/public/GuestScreen";
import { BrandButton, PublicEmptyState, useWorkspace } from "@/components/public/PublicAppShell";
import { GuestSignInPrompt } from "@/components/public/GuestSignInPrompt";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { brandFallback } from "@/lib/public-apps";
import { useCustomerSession } from "@/lib/public-session";
import { money } from "@/lib/public-delivery";
import { useGuestProfile, useGuestScreenView, useMyStays } from "@/lib/guest-app";
import {
  handoverLabels,
  laundryRefusals,
  laundryStatusLabels,
  useLaundryOffering,
  useMyLaundry,
  usePlaceLaundryOrder,
  type HandoverMode,
} from "@/lib/guest-laundry";

export const Route = createFileRoute("/guest/$hotelSlug/laundry")({
  head: () => ({
    meta: [
      { title: "Laundry — NEØ Guest" },
      {
        name: "description",
        content: "Send laundry to the hotel's laundry team, from your room or as a walk-in customer.",
      },
      { property: "og:title", content: "Laundry — NEØ Guest" },
      {
        property: "og:description",
        content: "Send laundry to the hotel's laundry team, from your room or as a walk-in customer.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: GuestLaundryPage,
});

function GuestLaundryPage() {
  const ws = useWorkspace();
  const { hotelSlug } = Route.useParams();
  const { user, loading } = useCustomerSession();
  const profile = useGuestProfile(ws.organization_id, user?.id, ws.branch_id);
  const customerId = profile.data?.["id"] as string | undefined;
  const offering = useLaundryOffering(ws.organization_id, ws.branch_id);
  const stays = useMyStays(ws.organization_id, ws.branch_id, user?.id);
  const mine = useMyLaundry(ws.organization_id, Boolean(customerId), customerId ?? "");
  const place = usePlaceLaundryOrder(ws.organization_id);
  useGuestScreenView(ws.organization_id, "laundry", Boolean(customerId));

  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [express, setExpress] = useState(false);
  const [handover, setHandover] = useState<HandoverMode>("drop_off");
  const [reservationId, setReservationId] = useState<string>("");
  const [instructions, setInstructions] = useState("");
  const intentStorageKey = `guest-laundry-intent:${ws.organization_id}:${ws.branch_id}:${user?.id ?? "signed-out"}`;
  const [intentKey, setIntentKey] = useState(() => {
    if (typeof window === "undefined") return crypto.randomUUID();
    return window.sessionStorage.getItem(intentStorageKey) ?? crypto.randomUUID();
  });
  useEffect(() => {
    window.sessionStorage.setItem(intentStorageKey, intentKey);
  }, [intentStorageKey, intentKey]);

  const rotateIntent = () => setIntentKey(crypto.randomUUID());

  const items = offering.data?.items ?? [];
  const activeStays = (stays.data ?? []).filter((s) =>
    ["checked-in", "checked_in", "in-house", "in_house"].includes(String(s["status"])),
  );

  const estimate = useMemo(
    () =>
      items.reduce((total, item) => {
        const qty = quantities[item.id] ?? 0;
        if (qty <= 0) return total;
        const unit = express && item.express_price > 0 ? item.express_price : item.normal_price;
        const line = qty * unit;
        return total + line + (line * (item.tax_rate ?? 0)) / 100;
      }, 0),
    [items, quantities, express],
  );

  const chosen = items
    .filter((item) => (quantities[item.id] ?? 0) > 0)
    .map((item) => ({ price_item_id: item.id, quantity: quantities[item.id] as number }));

  async function submit() {
    if (!ws.branch_id || chosen.length === 0) return;
    try {
      const result = await place.mutateAsync({
        branchId: ws.branch_id,
        items: chosen,
        express,
        handover,
        reservationId: reservationId || null,
        instructions,
        channel: "NEO_APP",
        intentKey,
      });
      if (!result.ok) {
        toast.error(laundryRefusals[result.reason] ?? "We could not place that laundry order.");
        return;
      }
      setQuantities({});
      setInstructions("");
      rotateIntent();
      toast.success(
        result.payment_intent === "charge_to_room"
          ? `Laundry ${result.laundry_number} sent — it will be charged to your room.`
          : `Laundry ${result.laundry_number} sent — ${money(result.total)} payable to the hotel.`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not place that laundry order.");
    }
  }

  if (!loading && !user) {
    return (
      <GuestScreen hotelSlug={hotelSlug} active="laundry">
        <GuestSignInPrompt hotelSlug={hotelSlug} title="Sign in to use laundry" description="See the hotel's live price list and keep every request with your stay history." />
      </GuestScreen>
    );
  }

  return (
    <GuestScreen hotelSlug={hotelSlug} active="laundry">
      <GuestPageIntro title="Laundry" description={`Send items to the laundry team at ${ws.hotel_name} and follow their progress.`}>
        <Link to="/guest/$hotelSlug/explore" params={{ hotelSlug }} search={{ section: "services" }} className="neo-guest-outline-action">Hotel services</Link>
        {customerId ? <a href="#laundry-history" className="neo-guest-outline-action">My laundry</a> : null}
      </GuestPageIntro>

      {loading || profile.isLoading || offering.isLoading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="size-5 animate-spin" aria-label="Loading laundry" style={{ color: "var(--guest-muted, #52627A)" }} />
        </div>
      ) : profile.isError || !customerId || offering.isError ? (
        <PublicEmptyState title="Laundry could not load"
          description="Refresh your guest account and the hotel’s laundry offering."
          action={<button type="button" className="neo-guest-secondary" onClick={() => void Promise.all([profile.refetch(), offering.refetch()])}>Try again</button>} />
      ) : !offering.data?.enabled ? (
        <GuestSection title="Not available yet">
          <PublicEmptyState
            title="Laundry is not offered here"
            description="This hotel has not switched on customer laundry."
          />
        </GuestSection>
      ) : items.length === 0 ? (
        <GuestSection title="Price list not published">
          <PublicEmptyState
            title="No laundry prices configured"
            description="The hotel still has to publish its laundry price list."
          />
        </GuestSection>
      ) : (
        <>
          <GuestSection title="What are you sending?" description="Prices are the hotel's published laundry rates.">
            <ul className="space-y-2">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-black/5 p-3"
                >
                  <div>
                    <p className="text-sm font-medium" style={{ color: "var(--guest-text, #07142D)" }}>
                      {item.name}
                    </p>
                    <p className="text-xs" style={{ color: "var(--guest-muted, #52627A)" }}>
                      {item.service_type} · {money(express && item.express_price > 0 ? item.express_price : item.normal_price)} ·{" "}
                      {item.turnaround_hours}h
                    </p>
                  </div>
                  <Input
                    type="number"
                    min={0}
                    className="w-20"
                    value={quantities[item.id] ?? 0}
                    onChange={(e) =>
                      setQuantities((prev) => ({ ...prev, [item.id]: Math.max(0, Number(e.target.value) || 0) }))
                    }
                    aria-label={`Quantity for ${item.name}`}
                  />
                </li>
              ))}
            </ul>
          </GuestSection>

          <GuestSection title="How should it be handled?">
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                {(["drop_off", "collection", "delivery"] as HandoverMode[])
                  .filter(
                    (mode) =>
                      mode === "drop_off" ||
                      (mode === "collection" && (offering.data?.collection || activeStays.length > 0)) ||
                      (mode === "delivery" && offering.data?.delivery),
                  )
                  .map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setHandover(mode)}
                      className="rounded-full border px-3 py-1.5 text-xs font-medium"
                      style={{
                        borderColor: handover === mode ? ws.primary_color : "rgba(0,0,0,0.1)",
                        color: handover === mode ? "var(--pa-accent-ink)" : "var(--guest-muted)",
                      }}
                    >
                      {handoverLabels[mode]}
                    </button>
                  ))}
              </div>

              <label className="flex items-center gap-2 text-sm" style={{ color: "var(--guest-text, #07142D)" }}>
                <input type="checkbox" checked={express} onChange={(e) => setExpress(e.target.checked)} />
                Express service
              </label>

              {activeStays.length > 0 ? (
                <div>
                  <p className="text-xs font-medium" style={{ color: "var(--guest-muted, #52627A)" }}>
                    Charge to a stay
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setReservationId("")}
                      className="rounded-full border px-3 py-1.5 text-xs"
                      style={{
                        borderColor: reservationId === "" ? ws.primary_color : "rgba(0,0,0,0.1)",
                        color: reservationId === "" ? "var(--pa-accent-ink)" : "var(--guest-muted)",
                      }}
                    >
                      Pay at the hotel
                    </button>
                    {activeStays.map((stay) => {
                      const id = String(stay["id"]);
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setReservationId(id)}
                          className="rounded-full border px-3 py-1.5 text-xs"
                          style={{
                            borderColor: reservationId === id ? ws.primary_color : "rgba(0,0,0,0.1)",
                            color: reservationId === id ? "var(--pa-accent-ink)" : "var(--guest-muted)",
                          }}
                        >
                          Room {String(stay["room_number"] ?? "—")} · {String(stay["confirmation_number"])}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <Textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="Anything the laundry team should know"
                rows={2}
              />

              <div className="flex items-center justify-between">
                <p className="text-sm font-semibold" style={{ color: "var(--guest-text, #07142D)" }}>
                  Estimated {money(estimate)}
                </p>
                <BrandButton onClick={() => void submit()} disabled={place.isPending || chosen.length === 0}>
                  {place.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
                  Send laundry
                </BrandButton>
              </div>
            </div>
          </GuestSection>
        </>
      )}

      <GuestSection id="laundry-history" title="My laundry">
        {mine.isLoading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="size-5 animate-spin" style={{ color: "var(--guest-muted, #52627A)" }} />
          </div>
        ) : (mine.data?.length ?? 0) === 0 ? (
          <PublicEmptyState title="Nothing sent yet" description="Laundry you send will be tracked here." />
        ) : (
          <ul className="space-y-2">
            {(mine.data ?? []).map((order) => (
              <li key={String(order["id"])} className="rounded-xl border border-black/5 p-3">
                <p className="text-sm font-medium" style={{ color: "var(--guest-text, #07142D)" }}>
                  {String(order["laundry_number"] ?? "Laundry order")} · {money(order["total"])}
                </p>
                <p className="text-xs" style={{ color: "var(--guest-muted, #52627A)" }}>
                  {laundryStatusLabels[String(order["status"])] ?? String(order["status"])} ·{" "}
            {String(order["payment_intent"]) === "charge_to_room" ? "Charged to your room" : "Payable at the hotel"} ·{" "}
                  {new Date(String(order["requested_at"])).toLocaleString()}
                </p>
                {order["folio_number"] ? (
                  <p className="mt-1 text-xs" style={{ color: "var(--guest-muted, #52627A)" }}>
                    {String(order["resident"]) === "true" ? "Stay folio" : "Service folio"}: {String(order["folio_number"])}
                  </p>
                ) : null}
                {(() => {
                  const events = Array.isArray(order["events"]) ? order["events"] as Record<string, unknown>[] : [];
                  const postingState = [...events].reverse().find((event) => event["event_type"] === "posting_changed")?.["to_posting_status"];
                  const status = String(order["status"] ?? "");
                  const paymentMessage = status === "cancelled"
                    ? "This order was cancelled. Check My Bill for any recorded payment or adjustment."
                    : postingState === "posted"
                      ? "The Laundry charge is posted. Your folio balance and confirmed receipts are available in My Bill."
                      : postingState === "blocked" || postingState === "failed"
                        ? "The Laundry charge needs staff review before it is treated as posted. Contact Reception if it remains unresolved."
                        : "The Laundry charge is not posted yet. It is added to the folio after service handover is completed.";
                  return (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-black/[0.03] p-2">
                      <p className="text-xs" style={{ color: "var(--guest-muted, #52627A)" }}>{paymentMessage}</p>
                      {order["folio_number"] ? (
                        <Link
                          to="/guest/$hotelSlug/folio"
                          params={{ hotelSlug }}
                          search={{ folio: String(order["folio_number"]) }}
                          className="neo-guest-outline-action"
                        >
                          View this bill and receipts
                        </Link>
                      ) : null}
                    </div>
                  );
                })()}
                {Array.isArray(order["items"]) && order["items"].length > 0 ? (
                  <p className="mt-2 text-xs" style={{ color: "var(--guest-muted, #52627A)" }}>
                    {(order["items"] as Record<string, unknown>[]).map((item) =>
                      `${String(item["quantity"])} × ${String(item["description"])} (${money(item["line_total"])})`,
                    ).join(" · ")}
                  </p>
                ) : null}
                {Array.isArray(order["events"]) && order["events"].length > 0 ? (
                  <ol aria-label={`Progress for ${String(order["laundry_number"] ?? "laundry order")}`} className="mt-3 space-y-2 border-l border-black/10 pl-3">
                    {(order["events"] as Record<string, unknown>[]).map((event, index) => {
                      const toStatus = String(event["to_status"] ?? "");
                      const toPosting = String(event["to_posting_status"] ?? "");
                      const label = event["event_type"] === "posting_changed"
                        ? (toPosting === "posted" ? "Service charge added to folio" : `Folio charge ${toPosting}`)
                        : event["event_type"] === "history_snapshot"
                          ? `Existing order status: ${laundryStatusLabels[toStatus] ?? toStatus}`
                        : (laundryStatusLabels[toStatus] ?? toStatus);
                      return (
                        <li key={`${String(event["occurred_at"])}-${index}`} className="text-xs">
                          <span className="font-medium" style={{ color: "var(--guest-text, #07142D)" }}>{label}</span>
                          {event["event_type"] === "history_snapshot" && toPosting === "posted" ? (
                            <span className="ml-2" style={{ color: "var(--guest-muted, #52627A)" }}>Charge already posted</span>
                          ) : null}
                          <span className="ml-2" style={{ color: "var(--guest-muted, #52627A)" }}>
                            {new Date(String(event["occurred_at"])).toLocaleString()}
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </GuestSection>
    </GuestScreen>
  );
}
