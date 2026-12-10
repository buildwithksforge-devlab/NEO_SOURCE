import { guardedRpc } from "./rpc-guard";
import { supabase } from "@/integrations/supabase/client";
import type { ExperienceBrand } from "./experience-brand";

export type AppPropertyDefaults = ExperienceBrand & {
  theme?: "light" | "dark";
  logo_light?: string;
  logo_dark?: string;
};

export async function fetchAppPropertyDefaults(branchId: string): Promise<AppPropertyDefaults | null> {
  const result = await guardedRpc<AppPropertyDefaults>(supabase, "neo_app_property_brand", { _branch: branchId });
  return result.error ? null : result.data;
}

export function propertyAppBrand(
  saved: ExperienceBrand | null | undefined,
  defaults: AppPropertyDefaults | null,
): ExperienceBrand {
  const inherited: ExperienceBrand = defaults ? {
    ...(defaults.primary ? { primary: defaults.primary } : {}),
    ...(defaults.accent ? { accent: defaults.accent } : {}),
    ...(defaults.surface ? { surface: defaults.surface } : {}),
    ...(defaults.ink ? { ink: defaults.ink } : {}),
    ...(defaults.body_font ? { body_font: defaults.body_font } : {}),
  } : {};
  return { ...inherited, ...saved };
}

export function propertyAppLogo(defaults: AppPropertyDefaults | null): string | null {
  return (defaults?.theme === "light" ? defaults.logo_light || defaults.logo_dark
    : defaults?.logo_dark || defaults?.logo_light) || null;
}
