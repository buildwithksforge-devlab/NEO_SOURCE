import { useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Heart, Loader2, Minus, Plus, UtensilsCrossed } from "lucide-react";
import { toast } from "sonner";
import { GuestScreen, GuestSection } from "@/components/public/GuestScreen";
import { PublicEmptyState, useWorkspace } from "@/components/public/PublicAppShell";
import { GuestSignInPrompt } from "@/components/public/GuestSignInPrompt";
import { brandFallback } from "@/lib/public-apps";
import { useCustomerSession } from "@/lib/public-session";
import { money, usePublicDeliverySettings, usePublishedDeliveryForGuest } from "@/lib/public-delivery";
import { useGuestProfile, useGuestScreenView } from "@/lib/guest-app";
import { chooseGuestFulfilment } from "@/lib/guest-presentation";
import { isPreviewMode } from "@/lib/preview-mode";
import {
  fulfilmentLabels,
  useGuestActiveStay,
  useGuestCart,
  useGuestCartMutations,
  useGuestFavourites,
  useGuestMenu,
  useGuestQuote,
  usePlaceDeliveryOrder,
  usePlaceRoomServiceOrder,
  useGuestMenuModifiers,
  useToggleFavourite,
  type FulfilmentType,
  type GuestModifierGroup,
  type PublicMenuItem,
} from "@/lib/guest-ordering";

export const Route = createFileRoute("/guest/$hotelSlug/order")({
  validateSearch: (search: Record<string, unknown>): { item?: string | undefined; room?: boolean } => ({
    item: typeof search["item"] === "string" ? search["item"] : undefined,
    ...(search["room"] === true ? { room: true } : {}),
  }),
  head: () => ({
    meta: [
      { title: "Order Food — NEØ Guest" },
      {
        name: "description",
        content:
          "Order room service, collection or delivery from the property's live kitchen menu.",
      },
      { property: "og:title", content: "Order Food — NEØ Guest" },
      {
        property: "og:description",
        content:
          "Order room service, collection or delivery from the property's live kitchen menu.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: OrderPage,
});

function OrderPage() {
  const ws = useWorkspace();
  const { hotelSlug } = Route.useParams();
  const { item: requestedItem, room } = Route.useSearch();
  const navigate = useNavigate();
  const preview = isPreviewMode();

  const { user, loading } = useCustomerSession();
  const profile = useGuestProfile(ws.organization_id, user?.id, ws.branch_id);
  const customerId = profile.data?.["id"] as string | undefined;

  const stay = useGuestActiveStay(ws.organization_id, ws.branch_id, user?.id);
  const inHouse = Boolean(stay.data?.reservation_id);

  const cart = useGuestCart(ws.organization_id, customerId);
  const basketLoading = loading || Boolean(user && profile.isLoading) || cart.isLoading;
  const basketError = profile.isError || cart.isError;
  const cartId = cart.data?.["id"] as string | undefined;
  const savedBranch = cart.data?.["branch_id"];
  const cartAtAnotherProperty = Boolean(ws.branch_id && savedBranch && savedBranch !== ws.branch_id);
  const cartItems =
    (cart.data?.["cart_items"] as Record<string, unknown>[] | undefined) ?? [];

  const [fulfilment, setFulfilment] = useState<FulfilmentType | null>(null);
  const savedFulfilment = cart.data?.["fulfilment_type"];
  // Choose a fulfilment mode using the light published catalogues. Running all
  // stock overlays together makes a guest who uses one mode wait on the others.
  const deliveryMenu = useGuestMenu(ws.organization_id, ws.branch_id, "delivery", true, false);
  const collectionMenu = useGuestMenu(ws.organization_id, ws.branch_id, "pickup", true, false);
  const roomMenu = useGuestMenu(ws.organization_id, ws.branch_id, "room-service", inHouse, false);
  const menus = { "room-service": roomMenu, pickup: collectionMenu, delivery: deliveryMenu };
  const deliveryWorkspace = usePublishedDeliveryForGuest(ws.organization_id, ws.branch_id, hotelSlug);
  const matchingDelivery = deliveryWorkspace.data;
  const defaultMode = room && inHouse ? "room-service" : chooseGuestFulfilment(inHouse, {
    "room-service": roomMenu.data, pickup: collectionMenu.data, delivery: deliveryMenu.data,
  }, requestedItem);

  const activeFulfilment: FulfilmentType =
    fulfilment ??
    (cartItems.length > 0 && (savedFulfilment === "pickup" ||
    savedFulfilment === "delivery" ||
    savedFulfilment === "room-service")
      ? savedFulfilment
      : defaultMode);

  const catalogue = menus[activeFulfilment];
  const choicePending = !(fulfilment || cartItems.length > 0 || (room && inHouse))
    && (deliveryMenu.isPending || collectionMenu.isPending || (inHouse && roomMenu.isPending));
  const stockCheckEnabled = !choicePending && catalogue.isSuccess && catalogue.data.length > 0;
  const liveMenu = useGuestMenu(ws.organization_id, ws.branch_id, activeFulfilment, stockCheckEnabled);
  const checkingStock = stockCheckEnabled && liveMenu.isPending;
  const menu = {
    data: liveMenu.data ?? catalogue.data,
    isLoading: catalogue.isLoading,
    isError: catalogue.isError && !liveMenu.data,
    refetch: catalogue.refetch,
  };
  const quote = useGuestQuote(cartAtAnotherProperty ? undefined : cartId);
  const { addItem, setQuantity, updateCart } = useGuestCartMutations(
    ws.organization_id,
    customerId,
    ws.branch_id ?? null,
  );

  const [customising, setCustomising] = useState<string | null>();

  const favourites = useGuestFavourites(ws.organization_id, customerId);
  const toggleFavourite = useToggleFavourite(ws.organization_id, customerId);
  const placeRoomService = usePlaceRoomServiceOrder();
  const placeDelivery = usePlaceDeliveryOrder();
  const cartBranch = ws.branch_id ?? (savedBranch as string | null | undefined) ?? null;
  const deliverySettings = usePublicDeliverySettings(ws.organization_id, cartBranch);
  const acceptedMethods = deliverySettings.data?.["allowed_payment_methods"];
  const cashEnabled = !deliverySettings.isError && Array.isArray(acceptedMethods) && acceptedMethods.includes("cash") &&
    deliverySettings.data?.["cod_enabled"] === true &&
    Number(quote.data?.grand_total) <= Number(deliverySettings.data?.["cod_limit"] ?? 0);

  useGuestScreenView(ws.organization_id, "order", Boolean(customerId));

  const selectedItem =
    requestedItem && menu.data?.some((entry) => entry.id === requestedItem)
      ? requestedItem
      : null;
  const activeCustomiser = customising === undefined ? selectedItem : customising;
  const modifiers = useGuestMenuModifiers(ws.organization_id, activeCustomiser ? [activeCustomiser] : []);

  const [paymentIntent, setPaymentIntent] = useState<
    "room-charge" | "pay-at-property"
  >("room-charge");
  const activePaymentIntent = stay.data?.can_charge_to_room ? paymentIntent : "pay-at-property";

  const busy = placeRoomService.isPending || placeDelivery.isPending;

  const grouped = new Map<string, PublicMenuItem[]>();
  for (const item of menu.data ?? []) {
    const key = item.category_name ?? "Menu";
    grouped.set(key, [...(grouped.get(key) ?? []), item]);
  }

  const itemById = new Map((menu.data ?? []).map((item) => [item.id, item]));
  const favouriteByItem = new Map(
    (favourites.data ?? []).map((favourite) => [
      String(favourite["menu_item_id"]),
      String(favourite["id"]),
    ]),
  );

  async function changeFulfilment(next: FulfilmentType) {
    if ((cartAtAnotherProperty && cartItems.length > 0) || next === activeFulfilment || updateCart.isPending || busy) return;

    if (!cartId || cartItems.length === 0) {
      // Adding the first item creates a cart with the selected type.
      setFulfilment(next);
      setCustomising(null);
      return;
    }

    try {
      // The quote and checkout routines use the cart's saved fulfilment_type.
      // Changing the selected button alone would leave the cart as delivery.
      await updateCart.mutateAsync({
        id: cartId,
        fulfilment_type: next,
        ...(next === "delivery"
          ? {}
          : { address_id: null, zone_id: null }),
      });

      setFulfilment(next);
      setCustomising(null);
    } catch {
      // The mutation displays its error toast. Keep the previous selection.
    }
  }

  async function checkout() {
    if (
      !canPlaceOrder ||
      !cartId ||
      cartAtAnotherProperty ||
      updateCart.isPending ||
      cart.data?.["fulfilment_type"] !== activeFulfilment ||
      (!matchingDelivery || activeFulfilment === "room-service") &&
        (quote.data?.fulfilment_type !== activeFulfilment || quote.data?.can_checkout !== true)
    ) {
      return;
    }

    try {
      if (activeFulfilment === "room-service") {
        const result = await placeRoomService.mutateAsync({
          cartId,
          paymentIntent: activePaymentIntent,
        });

        toast.success(
          result.charged_to_room
            ? `Order ${result.order_number} sent to the kitchen and charged to your room`
            : `Order ${result.order_number} sent to the kitchen`,
        );

        void navigate({
          to: "/guest/$hotelSlug/orders/$orderReference",
          params: {
            hotelSlug,
            orderReference: result.order_number,
          },
        });
        return;
      }

      if (matchingDelivery && deliveryWorkspace.data) {
        void navigate({ to: "/delivery/$hotelSlug/checkout", params: { hotelSlug: deliveryWorkspace.data.slug } });
        return;
      }
      if (activeFulfilment === "delivery" && !cashEnabled) return;
      const result = await placeDelivery.mutateAsync({
        cartId,
        paymentMethod:
          activeFulfilment === "pickup" ? "pay-on-collection" : "cash",
      });

      toast.success(`Order ${result.order_number} placed`);

      void navigate({
        to: "/guest/$hotelSlug/orders/$orderReference",
        params: {
          hotelSlug,
          orderReference: result.order_number,
        },
      });
    } catch {
      // The mutation displays the server error toast.
    }
  }

  const canPlaceOrder =
    !busy &&
    !preview &&
    !updateCart.isPending &&
    Boolean(cartId) &&
    cart.data?.["fulfilment_type"] === activeFulfilment &&
    (activeFulfilment !== "room-service" && matchingDelivery ||
      !quote.isError && quote.data?.fulfilment_type === activeFulfilment && quote.data?.can_checkout === true &&
      (activeFulfilment === "room-service" || (deliveryWorkspace.isSuccess && (activeFulfilment === "pickup" || cashEnabled))));

  return (
    <GuestScreen hotelSlug={hotelSlug} active="explore">
      <section className="neo-guest-explore-heading">
        <h1 className="neo-public-title">{matchingDelivery ? "Room service" : "Order food"}</h1>
      </section>

      {basketLoading ? (
        <p className="mt-4 flex items-center gap-2 text-sm text-[var(--guest-text)]" role="status">
          <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden /> Loading your basket…
        </p>
      ) : basketError ? (
        <PublicEmptyState title="Your basket couldn’t load" description="Try again to retrieve your saved items."
          action={<button type="button" className="neo-guest-outline-action"
            onClick={() => void (profile.isError ? profile.refetch() : cart.refetch())}>Retry basket</button>} />
      ) : matchingDelivery && activeFulfilment !== "room-service" ? (
        <div className="mt-4">
          <PublicEmptyState
            title="Delivery & collection"
            description={cartItems.length && !cartAtAnotherProperty ? "Your basket is ready to review in Delivery." : "Browse the menu and pay in the Delivery app."}
            action={cartItems.length && !cartAtAnotherProperty
              ? <Link to="/delivery/$hotelSlug/cart" params={{ hotelSlug: matchingDelivery.slug }} className="neo-guest-outline-action">Review basket</Link>
              : <Link to="/delivery/$hotelSlug" params={{ hotelSlug: matchingDelivery.slug }} search={requestedItem ? { item: requestedItem, mode: activeFulfilment } : { mode: activeFulfilment }} className="neo-guest-outline-action">Open Delivery</Link>}
          />
          {inHouse && cartItems.length === 0 ? (
            <button type="button" className="neo-guest-outline-action mt-3" onClick={() => void changeFulfilment("room-service")}>Order to my room</button>
          ) : null}
        </div>
      ) : !loading && !user ? (
        <GuestSignInPrompt
          hotelSlug={hotelSlug}
          title="Sign in to order"
          description="Your basket, saved dishes, checkout and live order updates stay with your hotel account."
        />
      ) : cartAtAnotherProperty && cartItems.length ? (
        <PublicEmptyState title="Your basket is at another property"
          description="Open the property where you started your basket to review or finish your order." />
      ) : (
        <>
          <GuestSection title={matchingDelivery ? "Deliver to my room" : "How would you like it?"}>
            {!matchingDelivery ? (
            <div className="flex flex-wrap gap-2">
              {(
                ["room-service", "pickup", "delivery"] as FulfilmentType[]
              ).map((option) => {
                const isActive = option === activeFulfilment;
                const unavailable = menus[option].isSuccess && menus[option].data.length === 0;
                const disabled = (option === "room-service" && !inHouse) || unavailable;

                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={isActive}
                    disabled={disabled || updateCart.isPending || busy}
                    onClick={() => void changeFulfilment(option)}
                    className="min-h-11 rounded-full border px-4 py-2 text-sm font-semibold disabled:opacity-60"
                    style={{
                      borderColor: isActive
                        ? ws.primary_color
                        : "rgba(0,0,0,0.1)",
                      color: isActive ? "var(--pa-on-primary)" : "var(--guest-text)",
                      background: isActive ? "var(--pa-primary)" : "var(--guest-surface)",
                    }}
                  >
                    {fulfilmentLabels[option]}
                    {unavailable ? " unavailable" : ""}
                  </button>
                );
              })}
            </div>
            ) : null}

            {activeFulfilment === "room-service" ? (
              <p className="mt-3 text-xs" style={{ color: "var(--guest-muted, #52627A)" }}>
                {inHouse
                  ? `Room ${stay.data?.room_number ?? "—"} · stay ${stay.data?.confirmation_number}`
                  : "Room service is available once you are checked in."}
              </p>
            ) : null}
          </GuestSection>

          <GuestSection
            title="Menu"
          >
            {checkingStock ? (
              <p role="status" className="mb-3 text-sm text-[var(--guest-muted)]">Checking live stock…</p>
            ) : stockCheckEnabled && (liveMenu.isError || menu.data?.some((item) => item.stock_checked === false)) ? (
              <p role="status" className="mb-3 text-sm text-[var(--guest-muted)]">Live stock is temporarily unavailable. Availability is checked when you place the order.</p>
            ) : null}
            {menu.isLoading ? (
              <div className="flex justify-center py-6">
                <Loader2
                  className="size-5 animate-spin"
                  style={{ color: "var(--guest-muted, #52627A)" }}
                />
              </div>
            ) : menu.isError ? (
              <PublicEmptyState title="The menu couldn’t load" description="Try refreshing this property’s menu."
                action={<button className="neo-guest-secondary" onClick={() => void menu.refetch()}>Retry menu</button>} />
            ) : (menu.data?.length ?? 0) === 0 ? (
              <PublicEmptyState
                title="Nothing available for this option"
                description="The property has not published items for this fulfilment type."
              />
            ) : (
              <div className="space-y-6">
                {[...grouped.entries()].map(([category, items]) => (
                  <div key={category}>
                    <p
                      className="text-xs font-semibold uppercase tracking-wide"
                      style={{ color: "var(--guest-muted, #52627A)" }}
                    >
                      {category}
                    </p>

                    <ul className="mt-2 space-y-2">
                      {items.map((item) => {
                        const soldOut = item.availability !== "available";
                        const favouriteId =
                          favouriteByItem.get(item.id) ?? null;

                        return (
                          <li
                            key={item.id}
                            data-sold-out={soldOut}
                            className="flex flex-wrap items-center gap-3 rounded-xl border border-black/5 p-3"
                          >
                            {item.image_url ? (
                              <img
                                src={item.image_url}
                                alt={item.name}
                                loading="lazy"
                                decoding="async"
                                className="size-14 rounded-lg object-cover"
                              />
                            ) : (
                              <span className="flex size-14 items-center justify-center rounded-lg bg-black/5">
                                <UtensilsCrossed
                                  className="size-5"
                                  style={{ color: "var(--guest-muted, #52627A)" }}
                                  aria-hidden
                                />
                              </span>
                            )}

                            <span className="min-w-0 flex-1">
                              <span
                                className="block text-sm font-medium"
                                style={{ color: "var(--guest-text, #07142D)" }}
                              >
                                {item.name}
                              </span>
                              <span
                                className="block truncate text-xs"
                                style={{ color: "var(--guest-muted, #52627A)" }}
                              >
                                {item.description ?? ""}
                              </span>
                              <span
                                className="mt-1 block text-sm font-semibold"
                                style={{ color: "var(--guest-text, #07142D)" }}
                              >
                                {money(item.base_price)}
                              </span>
                            </span>

                            <span className="flex items-center gap-1">
                              <button
                                type="button"
                                aria-label={
                                  favouriteId
                                    ? "Remove favourite"
                                    : "Save as favourite"
                                }
                                onClick={() =>
                                  toggleFavourite.mutate({
                                    menuItemId: item.id,
                                    favouriteId,
                                  })
                                }
                                className="rounded-full p-2"
                              >
                                <Heart
                                  className="size-4"
                                  style={{
                                    color: favouriteId
                                      ? ws.primary_color
                                      : brandFallback.steel,
                                  }}
                                  fill={
                                    favouriteId
                                      ? ws.primary_color
                                      : "none"
                                  }
                                  aria-hidden
                                />
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  setCustomising(
                                    activeCustomiser === item.id
                                      ? null
                                      : item.id,
                                  )
                                }
                                disabled={soldOut || addItem.isPending || updateCart.isPending}
                                aria-expanded={!soldOut && activeCustomiser === item.id}
                                className="min-h-11 min-w-11 rounded-full px-3 py-1.5 text-sm font-semibold"
                                style={{
                                  background:
                                    ws.primary_color || brandFallback.primary,
                                  color: "var(--pa-on-primary)",
                                }}
                              >
                                {soldOut ? "Out of stock" : "Add"}
                              </button>
                            </span>

                            {!soldOut && activeCustomiser === item.id && modifiers.isError ? (
                              <button type="button" className="mt-3 min-h-11 text-sm font-semibold underline"
                                onClick={() => void modifiers.refetch()}>Options couldn’t load. Retry</button>
                            ) : null}
                            {!soldOut && activeCustomiser === item.id && modifiers.isPending ? (
                              <p role="status" className="mt-3 text-sm">Loading options…</p>
                            ) : null}
                            {!soldOut && activeCustomiser === item.id && modifiers.isSuccess ? (
                              <ItemCustomiser
                                groups={
                                  (modifiers.data ?? {})[item.id] ?? []
                                }
                                accent={
                                  ws.primary_color || brandFallback.primary
                                }
                                busy={
                                  checkingStock || addItem.isPending || updateCart.isPending
                                }
                                onCancel={() => setCustomising(null)}
                                onAdd={(payload) => {
                                  addItem.mutate(
                                    {
                                      fulfilment: activeFulfilment,
                                      menuItemId: item.id,
                                      ...payload,
                                    },
                                    {
                                      onSuccess: () =>
                                        setCustomising(null),
                                    },
                                  );
                                }}
                              />
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </GuestSection>

          <GuestSection title="Your order">
            {cartItems.length === 0 ? (
              <PublicEmptyState
                title="Your basket is empty"
                description="Add something from the menu above."
              />
            ) : (
              <>
                <ul className="divide-y divide-black/5">
                  {cartItems.map((line) => {
                    const item = itemById.get(
                      String(line["menu_item_id"]),
                    );
                    const quantity = Number(line["quantity"] ?? 1);

                    return (
                      <li
                        key={String(line["id"])}
                        className="flex items-center justify-between gap-3 py-3"
                      >
                        <span className="min-w-0">
                          <span
                            className="block text-sm font-medium"
                            style={{ color: "var(--guest-text, #07142D)" }}
                          >
                            {item?.name ?? "Item"}
                          </span>

                          {line["special_instructions"] ? (
                            <span
                              className="block text-xs"
                              style={{ color: "var(--guest-muted, #52627A)" }}
                            >
                              {String(line["special_instructions"])}
                            </span>
                          ) : null}

                          {line["allergy_note"] ? (
                            <span
                              className="block text-xs font-semibold"
                              style={{ color: "#B3261E" }}
                            >
                              Allergy: {String(line["allergy_note"])}
                            </span>
                          ) : null}
                        </span>

                        <span className="flex items-center gap-2">
                          <button
                            type="button"
                            aria-label="Decrease quantity"
                            onClick={() =>
                              setQuantity.mutate({
                                id: String(line["id"]),
                                quantity: quantity - 1,
                              })
                            }
                            className="rounded-full border border-black/10 p-1.5"
                          >
                            <Minus
                              className="size-3.5"
                              style={{ color: "var(--guest-muted, #52627A)" }}
                              aria-hidden
                            />
                          </button>

                          <span className="w-5 text-center text-sm">
                            {quantity}
                          </span>

                          <button
                            type="button"
                            aria-label="Increase quantity"
                            onClick={() =>
                              setQuantity.mutate({
                                id: String(line["id"]),
                                quantity: quantity + 1,
                              })
                            }
                            className="rounded-full border border-black/10 p-1.5"
                          >
                            <Plus
                              className="size-3.5"
                              style={{ color: "var(--guest-muted, #52627A)" }}
                              aria-hidden
                            />
                          </button>
                        </span>
                      </li>
                    );
                  })}
                </ul>

                {quote.isError ? (
                  <div className="mt-4 text-sm text-[var(--guest-text)]">
                    <p role="status">Your order total couldn’t load.</p>
                    <button type="button" className="neo-guest-outline-action mt-2" onClick={() => void quote.refetch()}>
                      Retry order total
                    </button>
                  </div>
                ) : quote.isLoading ? (
                  <p className="mt-4 text-sm text-[var(--guest-text)]" role="status">Calculating your order total…</p>
                ) : quote.data ? (
                  <dl className="mt-4 space-y-1.5 text-sm">
                    <Line
                      label="Subtotal"
                      value={money(quote.data.subtotal)}
                    />
                    {quote.data.tax_breakdown?.map((tax) =>
                      <Line key={tax.label} label={tax.label} value={money(tax.amount)} />
                    ) ?? (quote.data.tax_total > 0 && (
                      <Line label="Tax included in subtotal" value={money(quote.data.tax_total)} />
                    ))}

                    {quote.data.service_charge ? (
                      <Line
                        label="Service charge"
                        value={money(quote.data.service_charge)}
                      />
                    ) : null}

                    {quote.data.discount_total ? (
                      <Line
                        label="Discount"
                        value={`- ${money(quote.data.discount_total)}`}
                      />
                    ) : null}

                    {quote.data.delivery_fee ? (
                      <Line
                        label="Delivery"
                        value={money(quote.data.delivery_fee)}
                      />
                    ) : null}

                    <Line
                      label="Total"
                      value={money(quote.data.grand_total)}
                      strong
                    />
                  </dl>
                ) : null}

                {quote.data?.issues?.length ? (
                  <ul className="mt-3 space-y-1 text-xs text-amber-700">
                    {quote.data.issues.map((issue) => (
                      <li key={issue}>
                        {issue.replace(/-/g, " ")}
                      </li>
                    ))}
                  </ul>
                ) : null}

                {activeFulfilment === "room-service" ? (
                  <div className="mt-4 space-y-2">
                    <p
                      className="text-xs font-medium"
                      style={{ color: "var(--guest-muted, #52627A)" }}
                    >
                      Payment
                    </p>

                    {(
                      [
                        {
                          value: "room-charge",
                          label: "Charge to my room",
                        },
                        {
                          value: "pay-at-property",
                          label: "Pay on delivery / at the desk",
                        },
                      ] as const
                    ).map((option) => (
                      <label
                        key={option.value}
                        className="flex items-center gap-2 text-sm"
                      >
                        <input
                          type="radio"
                          name="payment-intent"
                          value={option.value}
                          checked={activePaymentIntent === option.value}
                          onChange={() =>
                            setPaymentIntent(option.value)
                          }
                          disabled={
                            option.value === "room-charge" &&
                            !stay.data?.can_charge_to_room
                          }
                        />
                        <span
                          style={{ color: "var(--guest-text, #07142D)" }}
                        >
                          {option.label}
                        </span>
                      </label>
                    ))}

                    {!stay.data?.can_charge_to_room ? (
                      <p
                        className="text-xs"
                        style={{ color: "var(--guest-muted, #52627A)" }}
                      >
                        Room charging is not open on your folio — the property
                        will settle this order at the desk.
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {activeFulfilment !== "room-service" && deliveryWorkspace.isError ? (
                  <button className="mt-3 min-h-11 text-sm font-semibold underline" onClick={() => void deliveryWorkspace.refetch()}>Checkout couldn’t load. Retry</button>
                ) : activeFulfilment === "delivery" && deliveryWorkspace.isSuccess && !matchingDelivery && !cashEnabled ? (
                  <p className="mt-3 text-sm text-amber-800">Delivery payment is unavailable for this basket. Choose collection or contact the property.</p>
                ) : null}
                <button
                  type="button"
                  onClick={() => void checkout()}
                  disabled={!canPlaceOrder}
                  className="neo-commerce-primary mt-5 w-full"
                >
                  {busy
                    ? "Sending to the kitchen…"
                    : preview
                      ? "Preview only"
                      : activeFulfilment !== "room-service" && matchingDelivery
                        ? "Continue to checkout"
                        : "Place order"}
                </button>
              </>
            )}
          </GuestSection>
        </>
      )}
    </GuestScreen>
  );
}

function Line({
  label,
  value,
  strong,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <div className="flex items-center justify-between">
      <dt style={{ color: "var(--guest-muted, #52627A)" }}>{label}</dt>
      <dd
        className={strong ? "font-semibold" : ""}
        style={{ color: "var(--guest-text, #07142D)" }}
      >
        {value}
      </dd>
    </div>
  );
}

/**
 * Per-item customisation. Options come from the property's published option
 * groups; the guest never states a price, so the extra charges shown here are
 * repriced by the database when the line is added.
 */
function ItemCustomiser({
  groups,
  accent,
  busy,
  onAdd,
  onCancel,
}: {
  groups: GuestModifierGroup[];
  accent: string;
  busy: boolean;
  onAdd: (payload: {
    optionIds: string[];
    specialInstructions?: string | undefined;
    allergyNote?: string | undefined;
  }) => void;
  onCancel: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [instructions, setInstructions] = useState("");
  const [allergy, setAllergy] = useState("");

  const toggle = (group: GuestModifierGroup, optionId: string) => {
    setSelected((previous) => {
      const ids = new Set(
        group.options.map((option) => option.option_id),
      );

      if (group.multi_select) {
        return previous.includes(optionId)
          ? previous.filter((id) => id !== optionId)
          : [...previous, optionId];
      }

      return [
        ...previous.filter((id) => !ids.has(id)),
        optionId,
      ];
    });
  };

  const missing = groups.filter(
    (group) =>
      group.required &&
      !group.options.some((option) =>
        selected.includes(option.option_id),
      ),
  );

  return (
    <div className="mt-3 w-full space-y-3 rounded-xl bg-black/[0.03] p-3">
      {groups.map((group) => (
        <fieldset key={group.group_id}>
          <legend
            className="text-xs font-semibold"
            style={{ color: "var(--guest-text, #07142D)" }}
          >
            {group.name}
            {group.required ? " · required" : ""}
          </legend>

          <div className="mt-1.5 flex flex-wrap gap-2">
            {group.options.map((option) => {
              const on = selected.includes(option.option_id);

              return (
                <button
                  key={option.option_id}
                  type="button"
                  onClick={() =>
                    toggle(group, option.option_id)
                  }
                  className="rounded-full border px-3 py-1 text-xs"
                  style={{
                    borderColor: on
                      ? accent
                      : "rgba(0,0,0,0.12)",
                    color: on ? accent : brandFallback.steel,
                    fontWeight: on ? 600 : 400,
                  }}
                >
                  {option.name}
                  {option.extra_charge
                    ? ` +${money(option.extra_charge)}`
                    : ""}
                </button>
              );
            })}
          </div>
        </fieldset>
      ))}

      <label
        className="block text-xs"
        style={{ color: "var(--guest-muted, #52627A)" }}
      >
        Special instructions
        <input
          value={instructions}
          onChange={(event) =>
            setInstructions(event.target.value)
          }
          placeholder="e.g. no onions, extra hot"
          className="mt-1 w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm"
        />
      </label>

      <label
        className="block text-xs"
        style={{ color: "var(--guest-muted, #52627A)" }}
      >
        Allergy note — the kitchen sees this on the ticket
        <input
          value={allergy}
          onChange={(event) => setAllergy(event.target.value)}
          placeholder="e.g. severe nut allergy"
          className="mt-1 w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm"
        />
      </label>

      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy || missing.length > 0}
          onClick={() =>
            onAdd({
              optionIds: selected,
              specialInstructions:
                instructions.trim() || undefined,
              allergyNote: allergy.trim() || undefined,
            })
          }
          className="min-h-11 rounded-full px-4 py-1.5 text-xs font-semibold disabled:opacity-50"
          style={{ background: accent, color: "var(--pa-on-primary)" }}
        >
          {busy ? "Adding…" : "Add to basket"}
        </button>

        <button
          type="button"
          onClick={onCancel}
          className="text-xs"
          style={{ color: "var(--guest-muted, #52627A)" }}
        >
          Cancel
        </button>

        {missing.length ? (
          <span
            className="text-xs"
            style={{ color: "var(--guest-muted, #52627A)" }}
          >
            Choose {missing.map((group) => group.name).join(", ")}
          </span>
        ) : null}
      </div>
    </div>
  );
}
