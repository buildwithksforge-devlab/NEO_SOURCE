import { supabase } from "@/integrations/supabase/client";
import { guardedRpc } from "@/lib/rpc-guard";
import { startupReadSignal, withStartupDeadline } from "@/lib/startup-deadline";
import { ensureSharedScreenSignedOut, retainSharedDisplaySession } from "@/lib/shared-production-display";

export const STAFF_DEVICE_TOKEN_KEY =
  "neo.staffPinDevice.token";
export const STAFF_DEVICE_META_KEY =
  "neo.staffPinDevice.meta";
export const STAFF_PIN_SESSION_KEY =
  "neo.staffPinSession.v1";

const DEVICE_TOKEN = /^neowd_[0-9a-f]{64}$/;

export type TrustedStaffDevice = {
  deviceId: string;
  branchId: string;
  propertyName: string;
  label: string;
  expiresAt: string;
};

type PairResult = {
  ok?: boolean;
  device_id?: string;
  device_token?: string;
  branch_id?: string;
  property_name?: string;
  label?: string;
  expires_at?: string;
};

type PinLoginResponse = {
  token_hash?: string;
  branch_id?: string;
  kind?: string;
  display_token?: string;
  expires_at?: string;
  error?: string;
  message?: string;
};

function storageAvailable() {
  return typeof window !== "undefined";
}

export function markStaffPinSession() {
  if (!storageAvailable()) return;
  try { window.sessionStorage.setItem(STAFF_PIN_SESSION_KEY, "1"); } catch { /* Storage unavailable. */ }
}

export function clearStaffPinSession() {
  if (!storageAvailable()) return;
  try { window.sessionStorage.removeItem(STAFF_PIN_SESSION_KEY); } catch { /* Storage unavailable. */ }
}

export function isStaffPinSession() {
  if (!storageAvailable()) return false;
  try { return window.sessionStorage.getItem(STAFF_PIN_SESSION_KEY) === "1"; } catch { return false; }
}

export function readTrustedStaffDevice():
  | TrustedStaffDevice
  | null {
  if (!storageAvailable()) return null;

  try {
    const token =
      window.localStorage.getItem(STAFF_DEVICE_TOKEN_KEY);
    const raw =
      window.localStorage.getItem(STAFF_DEVICE_META_KEY);

    if (!token || !DEVICE_TOKEN.test(token) || !raw) {
      return null;
    }

    const device = JSON.parse(raw) as TrustedStaffDevice;

    if (
      !device.deviceId ||
      !device.branchId ||
      !device.propertyName ||
      !device.label ||
      !device.expiresAt
    ) {
      return null;
    }

    if (Date.parse(device.expiresAt) <= Date.now()) {
      clearTrustedStaffDevice();
      return null;
    }

    return device;
  } catch {
    return null;
  }
}

export function clearTrustedStaffDevice() {
  if (!storageAvailable()) return;

  window.localStorage.removeItem(STAFF_DEVICE_TOKEN_KEY);
  window.localStorage.removeItem(STAFF_DEVICE_META_KEY);
}

export async function pairTrustedStaffDevice(
  branchId: string,
  label: string,
): Promise<TrustedStaffDevice> {
  const { data, error } = await guardedRpc<PairResult>(
    supabase,
    "neo_staff_login_device_pair",
    {
      _branch: branchId,
      _label: label,
    },
  );

  if (error) throw new Error(error.message);
  return saveTrustedStaffDevice(data);
}

export async function activateTrustedStaffDevice(value: string): Promise<TrustedStaffDevice> {
  const code = value.trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(code)) throw new Error("Enter the 32-character activation code from your administrator.");
  const { data, error } = await guardedRpc<PairResult>(supabase, "neo_device_activation_claim", { _code: code });
  if (error) throw new Error(error.message);
  return saveTrustedStaffDevice(data);
}

function saveTrustedStaffDevice(data: PairResult | null): TrustedStaffDevice {
  const token = data?.device_token ?? "";

  if (
    !data?.ok ||
    !DEVICE_TOKEN.test(token) ||
    !data.device_id ||
    !data.branch_id ||
    !data.property_name ||
    !data.label ||
    !data.expires_at
  ) {
    throw new Error(
      "The trusted-device response was incomplete.",
    );
  }

  const device: TrustedStaffDevice = {
    deviceId: data.device_id,
    branchId: data.branch_id,
    propertyName: data.property_name,
    label: data.label,
    expiresAt: data.expires_at,
  };

  // The raw token exists only in this authorised browser. The database stores
  // its SHA-256 hash, and PINs remain server-side inputs only.
  window.localStorage.setItem(STAFF_DEVICE_TOKEN_KEY, token);
  window.localStorage.setItem(
    STAFF_DEVICE_META_KEY,
    JSON.stringify(device),
  );

  return device;
}

export async function revokeTrustedStaffDevice() {
  const device = readTrustedStaffDevice();

  if (!device) {
    clearTrustedStaffDevice();
    return;
  }

  const { error } = await guardedRpc(
    supabase,
    "neo_staff_login_device_revoke",
    { _device: device.deviceId },
  );

  if (error) throw new Error(error.message);

  clearTrustedStaffDevice();
}

export async function signInWithStaffPin(
  pin: string,
  expectedBranchId?: string,
): Promise<{ kind: "staff" | "display"; branchId: string }> {
  if (!/^[0-9]{6}$/.test(pin)) {
    throw new Error("Enter your six-digit PIN.");
  }

  if (!storageAvailable()) {
    throw new Error(
      "Staff PIN sign-in is unavailable on this device.",
    );
  }

  const token =
    window.localStorage.getItem(STAFF_DEVICE_TOKEN_KEY);

  if (!token || !DEVICE_TOKEN.test(token)) {
    clearTrustedStaffDevice();
    throw new Error(
      "This device has not been authorised for staff PIN sign-in.",
    );
  }

  const { result, payload } = await (async () => {
    try {
      const result = await fetch("/api/public/staff-pin-login", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pin }),
        signal: startupReadSignal(undefined, 17_000),
      });
      return { result, payload: await result.json() as PinLoginResponse };
    } catch {
      throw new Error("Could not reach PIN sign-in. Try again on this authorised device.");
    }
  })();

  if (!result.ok) {
    if (result.status === 401 && payload.error === "device") {
      clearTrustedStaffDevice();
    }

    throw new Error(
      payload.message ??
        "PIN not accepted. Check your PIN or ask your supervisor.",
    );
  }

  if (!payload.branch_id) {
    throw new Error(
      "Staff PIN sign-in returned an incomplete response.",
    );
  }

  if (expectedBranchId && payload.branch_id !== expectedBranchId) {
    throw new Error("This PIN was verified at a different property. Use the station link for this device's property.");
  }

  if (payload.kind === "display") {
    if (!payload.display_token || !/^[0-9a-f]{64}$/.test(payload.display_token) ||
      !payload.expires_at || !(Date.parse(payload.expires_at) > Date.now())) {
      throw new Error("The station display session could not be confirmed.");
    }
    await withStartupDeadline(ensureSharedScreenSignedOut());
    clearStaffPinSession();
    retainSharedDisplaySession(payload.display_token, payload.expires_at);
    return { kind: "display", branchId: payload.branch_id };
  }

  if (!payload.token_hash) {
    throw new Error("Staff PIN sign-in returned an incomplete response.");
  }

  const verified = await supabase.auth.verifyOtp({
    token_hash: payload.token_hash,
    type: "magiclink",
  });

  if (verified.error || !verified.data.session) {
    throw new Error(
      "The staff session could not be started. Please try again.",
    );
  }

  markStaffPinSession();

  return { kind: "staff", branchId: payload.branch_id };
}
