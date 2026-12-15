// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { GuestImage } from "@/components/public/GuestImage";

afterEach(cleanup);

it("retries a failed responsive rendition with the original and then restores the reserved fallback", () => {
  const source = "https://photos.supabase.co/storage/v1/object/public/menu/photo.webp";
  const view = render(<GuestImage src={source} alt="Menu photo" width={320} height={180} fallback="Photo unavailable" />);
  const responsive = screen.getByRole("img");
  expect(responsive.getAttribute("srcset")).toContain("/storage/v1/render/image/public/");
  fireEvent.error(responsive);
  const original = screen.getByRole("img");
  expect(original.getAttribute("src")).toBe(source);
  expect(original.hasAttribute("srcset")).toBe(false);
  fireEvent.error(original);
  expect(screen.queryByRole("img")).toBeNull();
  expect(view.getByText("Photo unavailable").parentElement?.style.aspectRatio).toBe("320 / 180");
});
