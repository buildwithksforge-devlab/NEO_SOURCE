import {clearChangedAccessViews} from "@/lib/view-access-cache";
import { guardedRpc } from "@/lib/rpc-guard";
import { retryStartupRead, STAFF_READ_DEADLINE_MS, startupReadSignal, withStartupDeadline } from "@/lib/startup-deadline";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { neoSignOut } from "@/lib/session-exit";
import { toast } from "sonner";
import { isStaffPinSession } from "@/lib/staff-pin-login";
import { clearPendingActions, replayPendingActions } from "@/lib/retry-after-reauth";
import { recoverMyWorkspace } from "@/lib/workspace-provisioning";
import { REAUTH_MESSAGE } from "@/lib/rpc-telemetry";
import {
  addGrant,
  canExactlyFromPermissions,
  canFromPermissions,
  canModuleFromPermissions,
} from "./permissions";
import {
  clearAccessCache,
  perfMark,
  readCachedAccess,
  recallOrganizationId,
  rememberOrganizationId,
  writeCachedAccess,
} from "./access-cache";
import {
  readPermissionFingerprint,
  resetPermissionFingerprint,
} from "./permission-fingerprint";



export type Profile = {
  id: string;
  organization_id: string;
  /** The group currently being worked in; null means the home group above. */
  active_organization_id?: string | null;
  full_name: string;
  staff_id: string;
  email: string;
  phone: string;
  avatar_url: string | null;
  branch_id: string | null;
  department_id: string | null;
  job_title: string;
  employment_status: string;
  account_status: string;
  must_change_password: boolean;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * The signed-in employee's actual place of work, resolved by the same database
 * helpers the row-level policies use. Never derived from a role name in the UI.
 */
export type AccessContext = {
  accessScope: "organisation" | "branch" | "department" | "team" | "self" | "technical";
  branchIds: string[];
  departmentIds: string[];
  stationIds: string[];
  accountStatus: string | null;
  accountType: string | null;
  setupComplete: boolean;
  dashboardKey: string | null;
  entitlements: Record<string, boolean>;
  roleIds: string[];
  individualGrants: number;
  individualDenials: number;
};

const EMPTY_ACCESS: AccessContext = {
  accessScope: "self",
  branchIds: [],
  departmentIds: [],
  stationIds: [],
  accountStatus: null,
  accountType: null,
  setupComplete: false,
  dashboardKey: null,
  entitlements: {},
  roleIds: [],
  individualGrants: 0,
  individualDenials: 0,
};

/**
 * Stage 1 — one explicit protected-workspace state machine. The shell must not
 * mount a protected screen until this reaches `ready`, so a signing-in user can
 * never be shown the previous account's tenant, dashboard, roles or records.
 */
export type AuthPhase =
  | "signed-out"
  | "authenticating"
  | "resolving-account"
  | "resolving-access"
  | "ready"
  | "setup-incomplete"
  | "suspended"
  | "denied"
  /** Session missing or no longer authorised — the only remedy is a new sign-in. */
  | "reauth-required"
  | "error";

type AuthContextValue = {
  loading: boolean;
  phase: AuthPhase;
  /** Human-readable reason for a terminal, non-ready phase. */
  phaseDetail: string | null;
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  organizationId: string | null;
  roleNames: string[];
  permissions: Set<string>;
  /** True once the effective-access resolver has answered for this session. */
  permissionsLoaded: boolean;
  isAdmin: boolean;
  /** Workplace scope (organisation, property, department, team or own work). */
  access: AccessContext;
  /** True once the workplace scope has been resolved for this session. */
  accessLoaded: boolean;
  /** True only for an incomplete Owner workspace attempt bound to this exact user. */
  canRecoverWorkspace: boolean;
  /** Explicitly completes the signed-in creator's own incomplete workspace. */
  recoverWorkspace: () => Promise<void>;
  /** `can(module, action)` or the feature-scoped `can(module, feature, action)`. */
  can: (module: string, actionOrFeature: string, action?: string) => boolean;
  /** Strict form for deliberately granted authorities; no action-class match. */
  canExact: (module: string, actionOrFeature: string, action?: string) => boolean;
  /** Module front door — true when the action is held on any feature of it. */
  canModule: (module: string, action?: string) => boolean;
  /** Module entitlement check — a permission cannot exceed the tenant's plan. */
  entitled: (featureKeyName: string) => boolean;

  refresh: () => Promise<void>;
  /** Re-reads effective access from the database without a full reload. */
  refreshPermissions: () => Promise<void>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Guest, delivery and rider surfaces are customer-facing products with their
 * own session model. They must never resolve a staff workspace (profile,
 * effective access, workspace link), never be redirected to the staff sign-in
 * screen, and never be signed out by the operator idle policy.
 */
const PUBLIC_SURFACE_PREFIXES = ["/guest/", "/delivery/", "/rider"];
function onPublicSurface(path = typeof window !== "undefined" ? window.location.pathname : "") {
  if (path === "/station-screen") return true; // Restricted bearer-token device; no staff workspace.
  return PUBLIC_SURFACE_PREFIXES.some((p) => path === p.replace(/\/$/, "") || path.startsWith(p));
}
/** How often a live session checks whether its granted access changed. */
const PERMISSION_POLL_MS = 60 * 1000;

/** Tenant-scoped browser keys cleared on logout; device preferences survive. */
const TENANT_CACHE_PREFIXES = ["neo.tenant", "neo.branch", "neo.brand", "neo.workspace", "neo.preview"];

type EffectiveAccess = {
  user_id: string | null;
  profile_id?: string | null;
  account_type: string | null;
  account_status: string | null;
  organization_id: string | null;
  branch_ids: string[] | null;
  department_ids: string[] | null;
  station_ids: string[] | null;
  access_scope: AccessContext["accessScope"] | null;
  is_org_admin: boolean | null;
  role_ids: string[] | null;
  role_names: string[] | null;
  permissions: { module: string; feature: string | null; action: string }[] | null;
  individual_grants: unknown[] | null;
  individual_denials: unknown[] | null;
  entitlements: Record<string, boolean> | null;
  dashboard_key: string | null;
  setup_complete: boolean | null;
  state: "no_account" | "suspended" | "setup_incomplete" | "ready" | null;
  /** Precise reason a non-ready state occurred, so it can be acted on. */
  state_reason?: string | null;
  recoverable?: boolean | null;
  access_version: string | null;
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const publicSurface = useRouterState({
    select: (state) => onPublicSurface(state.location.pathname)
      && !state.matches.some((match) => match.routeId === "/_shell"),
  });
  const queryClient = useQueryClient();
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [confirmedOrganizationId, setConfirmedOrganizationId] = useState<string | null>(null);
  const [roleNames, setRoleNames] = useState<string[]>([]);
  const [permissions, setPermissions] = useState<Set<string>>(new Set());
  const [permissionsLoaded, setPermissionsLoaded] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [access, setAccess] = useState<AccessContext>(EMPTY_ACCESS);
  const [accessLoaded, setAccessLoaded] = useState(false);
  const [canRecoverWorkspace, setCanRecoverWorkspace] = useState(false);
  const [phase, setPhase] = useState<AuthPhase>("authenticating");
  const [phaseDetail, setPhaseDetail] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const bootstrapped = useRef(false);
  const permissionVersion = useRef<string | null>(null);
  const activeUserId = useRef<string | null>(null);
  const exiting = useRef(false);
  const wasPublicSurface = useRef(publicSurface);
  /** One in-flight account resolution per user, shared by concurrent callers. */
  const inflightContext = useRef<{ userId: string; promise: Promise<void> } | null>(null);
  /** The user whose sign-in stamp has already been written in this tab. */
  const stampedFor = useRef<string | null>(null);
  const profileWriteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);


  /** Wipe every trace of the previous account before another one is resolved. */
  const clearWorkspaceState = useCallback(() => {
    setProfile(null);
    setConfirmedOrganizationId(null);
    setRoleNames([]);
    setPermissions(new Set());
    setIsAdmin(false);
    setPermissionsLoaded(false);
    setAccess(EMPTY_ACCESS);
    setAccessLoaded(false);
    setCanRecoverWorkspace(false);
    setPhaseDetail(null);
    permissionVersion.current = null;
    bootstrapped.current = false;
    clearTimeout(profileWriteTimer.current);
    resetPermissionFingerprint();
    inflightContext.current = null;
    stampedFor.current = null;
    clearAccessCache();
    try {
      supabase.removeAllChannels();
    } catch {
      /* realtime may not be connected */
    }
    queryClient.cancelQueries();
    queryClient.clear();
    try {
      const keys = Object.keys(window.localStorage);
      for (const key of keys) {
        if (TENANT_CACHE_PREFIXES.some((p) => key.startsWith(p))) window.localStorage.removeItem(key);
      }
      window.sessionStorage.clear();


    } catch {
      /* storage unavailable */
    }
  }, [queryClient]);

  /** Applies one effective-access contract to the workspace state machine. */
  const applyAccess = useCallback((a: EffectiveAccess) => {
    // A changed access contract invalidates answers computed under the old one.
    // Clear before publishing the new grants so reused unscoped keys cannot keep them.
    const nextVersion = a.access_version ?? null;
    clearChangedAccessViews(queryClient, permissionVersion.current, nextVersion);
    const set = new Set<string>();
    for (const row of a.permissions ?? []) addGrant(set, row.module, row.feature, row.action);
    setPermissions(set);
    setPermissionsLoaded(true);

    setRoleNames(a.role_names ?? []);
    setIsAdmin(Boolean(a.is_org_admin));
    setAccess({
      accessScope: a.access_scope ?? "self",
      branchIds: a.branch_ids ?? [],
      departmentIds: a.department_ids ?? [],
      stationIds: a.station_ids ?? [],
      accountStatus: a.account_status ?? null,
      accountType: a.account_type ?? null,
      setupComplete: Boolean(a.setup_complete),
      dashboardKey: a.dashboard_key ?? null,
      entitlements: a.entitlements ?? {},
      roleIds: a.role_ids ?? [],
      individualGrants: (a.individual_grants ?? []).length,
      individualDenials: (a.individual_denials ?? []).length,
    });
    setAccessLoaded(true);
    setConfirmedOrganizationId(a.organization_id);
    permissionVersion.current = a.access_version ?? null;
    setCanRecoverWorkspace(Boolean(a.recoverable));

    const reason = a.state_reason ?? null;
    const REASON_TEXT: Record<string, string> = {
      provisioning_incomplete:
        "Your workspace setup did not finish. It can be resumed — try again, or ask an administrator to complete it.",
      staff_record_missing: "No staff record is linked to this sign-in.",
      account_suspended: "This account is not active.",
      membership_missing: "Your staff record exists but is not linked to an organisation yet.",
      membership_inactive: "Your organisation membership is not active.",
      property_assignment_missing: "You have no property assignment yet.",
      role_missing: "No role has been assigned to your account yet.",
      department_assignment_missing: "You have no department assignment yet.",
    };

    switch (a.state) {
      case "suspended":
        setPhase("suspended");
        setPhaseDetail(`This account is ${a.account_status ?? "not active"}.`);
        break;
      case "no_account":
        setPhase("denied");
        setPhaseDetail(
          (reason && REASON_TEXT[reason]) ?? "No staff record is linked to this sign-in.",
        );
        break;
      case "setup_incomplete":
        setPhase("setup-incomplete");
        setPhaseDetail(
          (reason && REASON_TEXT[reason]) ?? "Your workplace assignment is not complete yet.",
        );
        break;
      default:
        setPhase("ready");
        setPhaseDetail(null);
    }
    perfMark("access:applied");
  }, [queryClient]);

  /**
   * Effective access always comes from the same resolver the database uses for
   * RLS, so the interface can never offer an action the backend would refuse —
   * nor hide one it allows. Role names are never used to grant access.
   *
   * The contract is cached for the tab and revalidated against the cheap
   * permission fingerprint, so a returning session opens without waiting for
   * the full resolver — and still cannot run one moment on stale authority.
   */
  const loadAccess = useCallback(
    async (
      userId?: string | null,
      publishAccess = applyAccess,
    ) => {
      const stillSignedIn = () => !userId || activeUserId.current === userId;
      if (userId) {
        const cached = readCachedAccess<EffectiveAccess>(userId);
        if (cached?.version) {
          // Revalidate cheaply; only re-resolve when authority actually changed.
          const { value: version, error: versionError } = await withStartupDeadline(
            readPermissionFingerprint(), 1_500,
          ).catch(() => ({ value: null, error: true }));
          if (!stillSignedIn()) return;
          if (!versionError && version === cached.version) {
            publishAccess(cached.payload);
            perfMark("access:cache-hit");
            perfMark("access:revalidated");
            return;
          }

        }
      }

      setPhase("resolving-access");
      perfMark("access:fetch-start");
      const { data, error } = await retryStartupRead((signal) =>
        withStartupDeadline(guardedRpc(
          supabase, "my_effective_access", undefined, undefined, undefined, signal,
        ), STAFF_READ_DEADLINE_MS + 1_000),
      );
      if (!stillSignedIn()) return;
      if (error || !data) {
        // A database error can occur with a valid session. Keep the account
        // signed in and let the user retry the authoritative read in place.
        const sessionResult = error?.code === "no_session"
          ? await withStartupDeadline(supabase.auth.getSession(), STAFF_READ_DEADLINE_MS).catch(() => null)
          : null;
        if (!stillSignedIn()) return;
        if (sessionResult && !sessionResult.error && !sessionResult.data.session) {
          setPhase("reauth-required");
          setPhaseDetail(REAUTH_MESSAGE);
          return;
        }
        setPermissions(new Set());
        setPermissionsLoaded(false);
        setAccessLoaded(false);
        setIsAdmin(false);
        setPhase("error");
        setPhaseDetail("The workspace could not check your permissions. Try again using this session.");
        return;
      }


      const a = data as unknown as EffectiveAccess;
      publishAccess(a);
      if (userId) writeCachedAccess(userId, a.access_version ?? null, a);
    },
    [applyAccess],
  );


  const runLoadContext = useCallback(
    async (activeUser: User) => {

      perfMark("login:context-start");
      setPhase("resolving-account");
      // Signing in READS authorisation and never writes it. Provisioning,
      // template application, role grants and workspace recovery are explicit
      // administrative operations — so an ordinary sign-in can no longer emit
      // `role.permission.granted` or `workspace.recovered` audit events
      // attributed to the employee who merely logged in.
      //
      // The profile read and the access contract are independent, so they are
      // resolved together rather than one after the other.
      let resolvedAccess: EffectiveAccess | undefined;
      const [{ data: prof, error: profileError }] = await Promise.all([
        retryStartupRead((signal) =>
          withStartupDeadline(supabase.from("profiles")
            .select("id,organization_id,active_organization_id,full_name,staff_id,email,phone,avatar_url,branch_id,department_id,job_title,employment_status,account_status,must_change_password,last_login_at,created_at,updated_at")
            .eq("id", activeUser.id)
            .abortSignal(signal).maybeSingle(), STAFF_READ_DEADLINE_MS + 1_000),
        ),
        loadAccess(activeUser.id, (result) => { resolvedAccess = result; }),
      ]);
      if (activeUserId.current !== activeUser.id) return;
      if (profileError) {
        // The effective-access resolver reads the staff record itself. A
        // failed details query can be tolerated when that server response has
        // positively verified this exact profile, workspace and staff grants.
        const org = resolvedAccess?.organization_id;
        if (org && resolvedAccess?.state === "ready"
          && resolvedAccess.account_type === "staff" && resolvedAccess.user_id === activeUser.id
          && resolvedAccess.profile_id === activeUser.id) {
          const previousOrg = recallOrganizationId(activeUser.id);
          if (previousOrg && previousOrg !== org) {
            clearWorkspaceState();
            writeCachedAccess(activeUser.id, resolvedAccess.access_version, resolvedAccess);
          }
          rememberOrganizationId(activeUser.id, org);
          setProfile(null);
          applyAccess(resolvedAccess);
          return;
        }
        setPhase("error");
        setPhaseDetail("Your staff profile could not be loaded. Try again to open your workspace.");
        return;
      }
      perfMark("login:profile-loaded");

      if (!prof && !bootstrapped.current) {
        bootstrapped.current = true;
        const { data: link, error: linkError } = await guardedRpc(
          supabase, "neo_workspace_link_status", undefined, undefined, undefined, startupReadSignal(),
        );
        if (activeUserId.current !== activeUser.id) return;
        if (linkError) {
          bootstrapped.current = false;
          setPhase("error");
          setPhaseDetail("Workspace setup status could not be checked. Try again.");
          return;
        }
        const status = (link ?? null) as {
          attempt_recorded?: boolean;
          recoverable?: boolean;
        } | null;
        setCanRecoverWorkspace(Boolean(status?.recoverable));
        setPhase(status?.recoverable ? "setup-incomplete" : "denied");
        setPhaseDetail(
          status?.recoverable
            ? "Your workspace setup was interrupted. Resume it to complete your Owner access securely."
            : status?.attempt_recorded
              ? "This workspace attempt cannot be recovered by this account. Contact an authorised administrator."
            : "No staff record is linked to this sign-in yet. Ask an administrator to provision your account.",
        );
        return;
      }

      // Self-heal the identity chain: the profile row is the single record for a
      // signed-in user, so fill any blanks from the auth account rather than
      // rendering a generic placeholder anywhere in the UI. This touches display
      // fields and the last-login stamp only — never roles or permissions.
      const resolved = prof as Profile | null;
      if (resolved) {
        // Tenant boundary: if this account now resolves to a different
        // workspace than the one last seen in this browser, every cached
        // tenant-bound query (Finance journals, receivables, aggregates) is
        // from the previous organisation and must be discarded before the new
        // workspace renders anything.
        const previousOrg = recallOrganizationId(activeUser.id);
        const nextOrg = resolved.active_organization_id ?? resolved.organization_id ?? null;
        if (previousOrg !== undefined && previousOrg !== null && previousOrg !== nextOrg) {
          clearWorkspaceState();
          if (resolvedAccess) writeCachedAccess(activeUser.id, resolvedAccess.access_version, resolvedAccess);
        }
        rememberOrganizationId(activeUser.id, nextOrg);

        const meta = (activeUser.user_metadata ?? {}) as Record<string, string>;
        const patch: Record<string, string> = {};
        if (!resolved.full_name?.trim() && (meta["full_name"] || activeUser.email)) {
          patch["full_name"] = meta["full_name"] || (activeUser.email ?? "").split("@")[0]!;
        }
        if (!resolved.email?.trim() && activeUser.email) patch["email"] = activeUser.email;
        // The sign-in stamp is written at most once every fifteen minutes.
        // This context reloads on every token refresh and tab focus, and an
        // unconditional write turned a display-only timestamp into one of the
        // busiest writes in the workspace.
        const lastStamp = resolved.last_login_at ? Date.parse(resolved.last_login_at) : 0;
        const stampIsStale = !lastStamp || Date.now() - lastStamp > 15 * 60_000;
        // …and at most once per resolved session in this tab, so a repeated
        // account resolution cannot issue the same write again.
        if (stampIsStale && stampedFor.current !== activeUser.id) {
          stampedFor.current = activeUser.id;
          patch["last_login_at"] = new Date().toISOString();
        }
        setProfile({ ...resolved, ...patch });
        if (resolvedAccess) applyAccess(resolvedAccess);

        // Spread profile writes across the first minute of a shift so they do
        // not contend with concurrent sign-ins and interactive work.
        if (Object.keys(patch).length > 0) {
          clearTimeout(profileWriteTimer.current);
          profileWriteTimer.current = setTimeout(() => {
            if (activeUserId.current !== activeUser.id || exiting.current) return;
            void supabase.from("profiles").update(patch as never).eq("id", activeUser.id)
              .abortSignal(startupReadSignal()).then(() => {});
          }, 15_000 + Math.random() * 45_000);
        }
      } else {
        setProfile(null);
      }
      perfMark("login:ready");
    },
    [loadAccess, clearWorkspaceState, applyAccess],
  );

  /**
   * One account resolution at a time.
   *
   * The initial session arrives twice — once from the explicit session read on
   * mount and once from the auth state listener — and both used to resolve the
   * whole account, so every workspace opened with two profile reads and two
   * effective-access resolutions. Concurrent callers for the same user now
   * share one resolution. This changes nothing about what is resolved: a
   * different user, or a later deliberate reload, still resolves afresh.
   */
  const loadContext = useCallback(
    (activeUser: User) => {
      // A guest or rider opening their own app is not a staff sign-in.
      if (wasPublicSurface.current) {
        setPhase("signed-out");
        return Promise.resolve();
      }
      const existing = inflightContext.current;
      if (existing && existing.userId === activeUser.id) return existing.promise;
      const promise = runLoadContext(activeUser).catch(() => {
        if (activeUserId.current !== activeUser.id) return;
        setPhase("error");
        setPhaseDetail("Your account could not be loaded. Try again to open your workspace.");
      }).finally(() => {
        if (inflightContext.current?.promise === promise) inflightContext.current = null;
      });
      inflightContext.current = { userId: activeUser.id, promise };
      return promise;
    },
    [runLoadContext],
  );

  useEffect(() => {
    const enteringStaff = wasPublicSurface.current && !publicSurface;
    wasPublicSurface.current = publicSurface;
    if (enteringStaff && session?.user && activeUserId.current === session.user.id) {
      void loadContext(session.user);
    }
  }, [publicSurface, session, loadContext]);


  const refreshPermissions = useCallback(async () => {
    const { data: auth } = await supabase.auth.getUser();
    if (!auth.user) return;
    // Authority is being re-resolved deliberately: no shared fingerprint answer
    // may survive into the new contract.
    resetPermissionFingerprint();
    await loadAccess(auth.user.id);
  }, [loadAccess]);



  const refresh = useCallback(async () => {
    if (exiting.current) return;
    const userAtStart = activeUserId.current;
    try {
      const { data, error } = await withStartupDeadline(supabase.auth.getSession(), STAFF_READ_DEADLINE_MS);
      if (exiting.current) return;
      if (error) throw error;
      const nextUserId = data.session?.user.id ?? null;
      if (activeUserId.current !== userAtStart && activeUserId.current !== nextUserId) return;
      if (activeUserId.current && activeUserId.current !== nextUserId) clearWorkspaceState();
      activeUserId.current = nextUserId;
      setSession(data.session);
      if (data.session?.user) {
        await loadContext(data.session.user);
      } else {
        setPhase("signed-out");
      }
    } catch {
      if (exiting.current || activeUserId.current !== userAtStart) return;
      setPhase("error");
      setPhaseDetail("Your session could not be restored. Try again to open your workspace.");
    } finally {
      setLoading(false);
    }
  }, [loadContext, clearWorkspaceState]);

  const recoverWorkspace = useCallback(async () => {
    setLoading(true);
    setPhase("resolving-account");
    try {
      await recoverMyWorkspace();
      clearAccessCache();
      const { data } = await supabase.auth.getUser();
      if (!data.user) throw new Error(REAUTH_MESSAGE);
      bootstrapped.current = false;
      await loadContext(data.user);
    } catch (error) {
      setPhase("setup-incomplete");
      setPhaseDetail(error instanceof Error ? error.message : "Workspace setup could not be resumed.");
      throw error;
    } finally {
      setLoading(false);
    }
  }, [loadContext]);

  useEffect(() => {
    let cancelled = false;

    const { data: sub } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (cancelled || exiting.current) return;
      setSession(nextSession);
      if (event === "SIGNED_OUT") {
        activeUserId.current = null;
        clearWorkspaceState();
        clearPendingActions();
        setPhase("signed-out");
        setLoading(false);
        /**
         * A lapsed or unrefreshable session also arrives here. Without leaving
         * the workspace route the mounted screens keep refetching anonymously,
         * and every tenant-scoped query answers "permission denied for
         * function current_org_id" instead of a clean sign-in prompt. Leave
         * for the sign-in screen once, keeping the intended destination.
         */
        if (typeof window !== "undefined" && !onPublicSurface() && !window.location.pathname.startsWith("/auth")) {
          const redirect = `${window.location.pathname}${window.location.search}`;
          navigate({ to: "/auth", search: { redirect }, replace: true });
        }
        return;
      }
      if (event === "SIGNED_IN" && nextSession?.user.id !== activeUserId.current) {
        /**
         * An action refused because the session had lapsed is replayed here,
         * so an operator who signs in again does not have to rebuild the
         * dispatch decision they had already made.
         */
        setTimeout(() => {
          void replayPendingActions().then(({ replayed }) => {
            if (replayed) toast.success(`Resumed ${replayed} action${replayed === 1 ? "" : "s"} after sign-in`);
          });
        }, 0);
      }
      if (nextSession?.user) {
        const sameAccount = activeUserId.current === nextSession.user.id;
        if (sameAccount && (event === "SIGNED_IN" || event === "INITIAL_SESSION" || event === "TOKEN_REFRESHED")) return;
        const switched = activeUserId.current !== null && activeUserId.current !== nextSession.user.id;
        if (switched) clearWorkspaceState();
        activeUserId.current = nextSession.user.id;
        setPhase("authenticating");
        // Defer async work out of the auth callback.
        setTimeout(() => {
          if (!cancelled && activeUserId.current === nextSession.user.id) {
            void loadContext(nextSession.user).finally(() => setLoading(false));
          }
        }, 0);
      }
    });

    void refresh();
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
  }, [loadContext, refresh, clearWorkspaceState, navigate]);

  const endSession = useCallback(async (expired = false) => {
    if (exiting.current) return;
    exiting.current = true;
    const pinSession = isStaffPinSession();
    activeUserId.current = null;
    setSession(null);
    setPhase("signed-out");
    clearWorkspaceState();
    clearPendingActions();
    await neoSignOut(queryClient, {
      to: pinSession ? "/auth?mode=pin" : expired ? "/session-expired" : "/auth",
    });
  }, [queryClient, clearWorkspaceState]);

  const signOut = useCallback(() => endSession(), [endSession]);

  // Automatic session timeout after inactivity.
  useEffect(() => {
    if (!session || onPublicSurface()) return;
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void endSession(true), IDLE_TIMEOUT_MS);
    };
    const events = ["mousemove", "keydown", "click", "scroll", "touchstart"];
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    reset();
    return () => {
      clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, reset));
    };
  }, [session, endSession]);

  // Permission changes made by an administrator must reach a live session
  // without a logout. A cheap fingerprint is polled and on tab focus; a full
  // reload only happens when that fingerprint actually changed.
  const signedInUserId = session?.user.id;
  useEffect(() => {
    if (!signedInUserId || phase !== "ready" || publicSurface) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (cancelled || document.visibilityState === "hidden") return;
      const { value: next, error } = await readPermissionFingerprint();
      if (error || cancelled) return;

      if (permissionVersion.current !== null && next !== permissionVersion.current) {
        // A change can come from a workspace switch on another device.
        await refresh();
      } else {
        permissionVersion.current = next;
      }
    };
    const schedule = () => {
      timer = setTimeout(() => {
        void check().finally(() => { if (!cancelled) schedule(); });
      }, PERMISSION_POLL_MS + Math.random() * 15_000);
    };
    schedule();
    const onFocus = () => {
      void check();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [signedInUserId, phase, publicSurface, refresh]);

  const value = useMemo<AuthContextValue>(
    () => ({
      loading,
      phase,
      phaseDetail,
      session,
      user: session?.user ?? null,
      profile,
      // The group being worked in. A person with one membership is unaffected;
      // a multi-group member follows their selected workspace, exactly as the
      // database access rules resolve it.
      organizationId: profile?.active_organization_id ?? profile?.organization_id ?? confirmedOrganizationId,
      roleNames,
      permissions,
      permissionsLoaded,
      isAdmin,
      access,
      accessLoaded,
      canRecoverWorkspace,
      recoverWorkspace,
      // Authority comes from granted permissions only. There is no name-based
      // bypass here: an administrator sees what their roles actually grant, so
      // the UI, Role Testing and the database policies all agree.
      can: canFromPermissions(permissions),
      canExact: canExactlyFromPermissions(permissions),
      canModule: canModuleFromPermissions(permissions),
      entitled: (featureKeyName: string) => {
        const value = access.entitlements[featureKeyName];
        return value === undefined ? true : value;
      },

      refresh,
      refreshPermissions,
      signOut,
    }),
    [
      loading,
      phase,
      phaseDetail,
      session,
      profile,
      confirmedOrganizationId,
      roleNames,
      permissions,
      permissionsLoaded,
      isAdmin,
      access,
      accessLoaded,
      canRecoverWorkspace,
      recoverWorkspace,
      refresh,
      refreshPermissions,
      signOut,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

export function useOptionalAuth() {
  return useContext(AuthContext);
}
